const { app, BrowserWindow } = require('electron');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { pathToFileURL } = require('url');

const ROOT = path.join(__dirname, '..');
const PROFILE = fs.mkdtempSync(path.join(os.tmpdir(), 'tabdesk-session-test-'));
const FIXTURE = path.join(PROFILE, 'renderer.html');

app.disableHardwareAcceleration();
app.setPath('userData', PROFILE);

let failures = 0;
const windows = [];
function ok(name, condition, detail) {
  if (condition) console.log(`  ok   ${name}`);
  else {
    failures += 1;
    console.log(`  FAIL ${name}${detail ? ` -> ${detail}` : ''}`);
  }
}

const source = (relative) => fs.readFileSync(path.join(ROOT, relative), 'utf8');

async function waitFor(window, expression, label) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (await window.webContents.executeJavaScript(expression)) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for ${label}`);
}

function setup(stage, fixture = {}) {
  const { installedAgents, restoredTabs } = fixture;
  return `(() => {
    const state = window.__sessionTest = {
      releases: 0,
      releasedSessions: [],
      terminalCreates: 0,
      terminalDisposes: 0,
      loadedAddons: [],
      selectionDisposes: 0,
      selectionSubscriptions: 0,
      characterJoiners: 0,
      webLinkHandler: null,
      clipboardBase64: null,
      clipboardProvider: null,
      clipboardWrites: [],
      clipboardReads: 0,
      pastes: [],
      imageOptions: null,
      progressListener: null,
      webglContextLoss: null,
      webglDisposes: 0,
      openedUrls: [],
      observers: 0,
      observerDisconnects: 0,
      backendStarts: 0,
      backendKills: 0,
      terminalIntents: [],
      quotaRequests: [],
      optionWrites: [],
      runtimeSelections: [],
      runtimeChangedListeners: [],
      dataListeners: 0,
      dataListenerCleanups: 0,
      dataCallbacks: new Map(),
      titleListener: null,
      rootLeaveSubscriptions: 0,
      rootLeaveChecks: 0,
      rootLeaveDecision: null,
      allocations: [],
      historyRequests: [],
      reconcileRequests: [],
      scrollbackRequests: [],
      historyRows: [],
      renames: [],
      tray: null,
      linkProviders: [],
      fileViewTargets: [],
      openedFiles: [],
    };
    const stage = ${JSON.stringify(stage)};

    window.t = (key, vars) => {
      if (stage === 'runtime-capabilities' && vars) return key + ':' + JSON.stringify(vars);
      return key;
    };
    window.ui = { theme: { terminal: {} }, onChange() {} };
    window.TabDeskFiles = {
      createFileView() {
        const element = document.createElement('div');
        element.className = 'panel files-test';
        return {
          element,
          hasUnsavedChanges: () => true,
          canLeave: () => true,
          confirmLeave: () => false,
          deactivate: async () => {},
          activate: async () => {},
          openTarget: async (target) => { state.fileViewTargets.push(target); return true; },
          onLanguage() {},
          onTheme() {},
        };
      },
    };

    window.Terminal = class TestTerminal {
      constructor(options) {
        state.terminalCreates += 1;
        this.cols = 80;
        this.rows = 24;
        this.options = options || {};
        this.unicode = { activeVersion: '6' };
        this.parser = { registerOscHandler() {} };
        this._core = { _selectionService: { shouldForceSelection: () => false } };
      }
      loadAddon(addon) {
        state.loadedAddons.push(addon.constructor.name);
        if (addon.activate) addon.activate(this);
      }
      open(element) { this.element = element; }
      getSelection() { return this.selection || ''; }
      hasSelection() { return Boolean(this.selection); }
      registerLinkProvider(provider) {
        state.linkProviders.push(provider);
        return { dispose() {} };
      }
      onScroll() { return { dispose() {} }; }
      onSelectionChange() {
        state.selectionSubscriptions += 1;
        return { dispose: () => { state.selectionDisposes += 1; } };
      }
      attachCustomKeyEventHandler(handler) { state.keyHandler = handler; }
      onData() { return { dispose() {} }; }
      onTitleChange(listener) {
        state.titleListener = listener;
        return { dispose() {} };
      }
      write() {}
      input() {}
      paste(text) { state.pastes.push(text); }
      registerCharacterJoiner() {
        state.characterJoiners += 1;
        return state.characterJoiners;
      }
      deregisterCharacterJoiner() {}
      refresh() {}
      focus() {}
      dispose() { state.terminalDisposes += 1; }
    };
    window.FitAddon = {
      FitAddon: class TestFitAddon {
        constructor() {
          if (stage === 'after-terminal') throw new Error('expected fit failure');
        }
        fit() {}
      },
    };
    window.WebLinksAddon = {
      WebLinksAddon: class TestWebLinksAddon {
        constructor(handler) { state.webLinkHandler = handler; }
      },
    };
    window.ClipboardAddon = {
      Base64: class TestBase64 {
        encodeText(text) { return btoa(unescape(encodeURIComponent(text))); }
        decodeText(text) { return decodeURIComponent(escape(atob(text))); }
      },
      ClipboardAddon: class TestClipboardAddon {
        constructor(base64, provider) {
          state.clipboardBase64 = base64;
          state.clipboardProvider = provider;
        }
      },
    };
    window.ImageAddon = {
      ImageAddon: class TestImageAddon {
        constructor(options) { state.imageOptions = options; }
      },
    };
    window.ProgressAddon = {
      ProgressAddon: class TestProgressAddon {
        onChange(listener) {
          state.progressListener = listener;
          return { dispose() {} };
        }
      },
    };
    window.Unicode11Addon = { Unicode11Addon: class TestUnicode11Addon {} };
    window.WebglAddon = {
      WebglAddon: class TestWebglAddon {
        onContextLoss(listener) {
          state.webglContextLoss = listener;
          return { dispose() {} };
        }
        dispose() { state.webglDisposes += 1; }
      },
    };
    window.ResizeObserver = class TestResizeObserver {
      constructor() { state.observers += 1; }
      observe() {}
      disconnect() { state.observerDisconnects += 1; }
    };

    const events = () => () => {};
    const asyncNull = async () => null;
    const defaultInstalled = stage === 'workspace-overview'
      ? [
        {
          id: 'codex',
          label: 'Codex',
          hint: 'agent.hint.codex',
          installed: true,
          capabilities: {
            resume: true, continue: true, sessionStore: true, transcript: true,
            transcriptLinks: true, quota: true, localUsage: true, instructions: true,
            globalInstructions: true, memory: true, skills: true, plugins: true,
            pluginTrust: false, nativeSelection: false, dedupeRedraws: false,
          },
          options: [
            { id: 'model', labelKey: 'bar.model', order: 10, onDefault: 'omit', defaultValue: 'default' },
          ],
          tui: {
            nativeSelection: false,
            dedupeRedraws: false,
            askingTitlePattern: { source: '^\\\\[\\\\s*[!.]\\\\s*\\\\]\\\\s*Action Required\\\\b', flags: '' },
          },
        },
      ]
      : ${JSON.stringify(
        installedAgents || [
          {
            id: 'codex',
            label: 'Codex',
            hint: 'agent.hint.codex',
            installed: true,
            capabilities: {
              resume: true,
              continue: true,
              sessionStore: true,
              transcript: true,
              transcriptLinks: true,
              quota: true,
              localUsage: true,
              instructions: true,
              globalInstructions: true,
              memory: true,
              skills: true,
              plugins: true,
              pluginTrust: false,
              nativeSelection: false,
              dedupeRedraws: false,
            },
            options: [],
            tui: {
              nativeSelection: false,
              dedupeRedraws: false,
              askingTitlePattern: {
                source: '^\\[\\s*[!.]\\s*\\]\\s*Action Required\\b',
                flags: '',
              },
            },
          },
        ],
      )};
    const runtimeSnapshot = {
      installed: defaultInstalled,
      catalog: defaultInstalled,
      defaultRuntime: null,
      fallbackRuntime: ${JSON.stringify(fixture.fallbackRuntime !== undefined ? fixture.fallbackRuntime : null)},
      byProject: { ...(${JSON.stringify(fixture.byProject || {})}) },
      launchOptions: { ...(${JSON.stringify(fixture.launchOptions || {})}) },
    };
    state.runtimeSnapshot = runtimeSnapshot;
    state.runtimeOptions = ${JSON.stringify(fixture.runtimeOptions || {})};
    state.quotaByRuntime = ${JSON.stringify(fixture.quotaByRuntime || {})};

    window.runtimes = {
      bootSnapshot: async () => JSON.parse(JSON.stringify(state.runtimeSnapshot)),
      getState: async (arg) => {
        const opts = typeof arg === 'string' ? { projectPath: arg } : (arg || {});
        const projectPath = opts.projectPath || null;
        const runtimeId = opts.runtimeId !== undefined
          ? opts.runtimeId
          : (Object.prototype.hasOwnProperty.call(state.runtimeSnapshot.byProject, projectPath)
            ? state.runtimeSnapshot.byProject[projectPath]
            : state.runtimeSnapshot.fallbackRuntime);
        if (runtimeId === null) {
          return { projectPath, runtimeId: null, descriptor: null, capabilities: {}, options: [] };
        }
        const descriptor = state.runtimeSnapshot.installed.find((d) => d.id === runtimeId) || null;
        const rawOpts = state.runtimeOptions[runtimeId] || (descriptor && descriptor.options) || [];
        const options = rawOpts.map((opt) => ({
          id: opt.id,
          labelKey: opt.labelKey,
          order: opt.order || 0,
          onDefault: opt.onDefault || 'omit',
          resolvedDefault: opt.resolvedDefault !== undefined ? opt.resolvedDefault : (opt.defaultValue || 'default'),
          value: (projectPath && state.runtimeSnapshot.launchOptions[opt.id + '|' + runtimeId + '|' + projectPath]) || 'default',
          choices: opt.choices || [{ id: 'default', label: 'Default', hint: null }],
        }));
        return {
          projectPath,
          runtimeId,
          descriptor,
          capabilities: (descriptor && descriptor.capabilities) || {},
          options,
        };
      },
      selectRuntime: async ({ projectPath, runtimeId }) => {
        state.runtimeSelections.push({ projectPath, runtimeId });
        state.runtimeSnapshot.byProject[projectPath] = runtimeId;
        return { ok: true, runtimeId };
      },
      setDefaultRuntime: async (runtimeId) => {
        state.runtimeSnapshot.defaultRuntime = runtimeId;
        return { ok: true, defaultRuntime: runtimeId, fallbackRuntime: runtimeId };
      },
      setLaunchOption: async ({ projectPath, runtimeId, optionId, value }) => {
        state.optionWrites.push({ projectPath, runtimeId, optionId, value });
        const key = optionId + '|' + runtimeId + '|' + projectPath;
        if (value === 'default') delete state.runtimeSnapshot.launchOptions[key];
        else state.runtimeSnapshot.launchOptions[key] = value;
        return { ok: true, value };
      },
      listSessions: async ({ cwd } = {}) => {
        state.historyRequests.push(cwd);
        return stage === 'workspace-overview' && cwd === '/srv/dev/trading/tradingagents'
          ? [{ runtimeId: 'codex', id: 'earlier-analysis', title: 'Earlier analysis', at: Date.now() }]
          : state.historyRows;
      },
      reconcileSessions: async ({ runtimeId, cwd, sessions = [], claimedIds = [] } = {}) => {
        state.reconcileRequests.push({ runtimeId, cwd, sessions, claimedIds });
        const rows = state.historyRows.filter((r) => (r.runtimeId ?? r.agent) === runtimeId);
        const claimed = new Set((claimedIds || []).filter(Boolean));
        for (const s of sessions) if (s && s.agentSession) claimed.add(s.agentSession);
        const startOf = (s) => (s.tmuxCreatedAt === undefined ? s.bornAt : s.tmuxCreatedAt);
        const inWindow = (s, born) =>
          s.tmuxCreatedAt > 0 && born >= s.tmuxCreatedAt && born - s.tmuxCreatedAt <= 120_000;
        const ordered = [...sessions].sort((a, b) => (startOf(a) || 0) - (startOf(b) || 0));
        const matches = [];
        for (const tab of ordered) {
          const had = Boolean(tab.agentSession);
          let row = had ? rows.find((r) => r.id === tab.agentSession) || null : null;
          const started = startOf(tab);
          if (!had && started) {
            const cands = rows.filter((r) => !claimed.has(r.id) && r.born && r.born >= started - 5000);
            if (tab.tmuxCreatedAt === undefined) {
              row = [...cands].sort((a, b) => a.born - b.born)[0] || null;
            } else {
              const [m, another] = cands.filter((r) => inWindow(tab, r.born));
              const contested = m && ordered.some((o) => o !== tab && !o.agentSession && inWindow(o, m.born));
              row = m && !another && !contested ? m : null;
            }
            if (row) {
              tab.agentSession = row.id;
              claimed.add(row.id);
            }
          }
          if (row) {
            matches.push({
              id: tab.id ?? null,
              session: tab.session ?? null,
              runtimeId,
              agentSession: row.id,
              title: row.title || null,
              at: row.at || 0,
              born: row.born || 0,
              newlyBound: !had,
            });
          }
        }
        return { ok: true, matches };
      },
      getQuota: async (runtimeId) => {
        state.quotaRequests.push(runtimeId);
        if (runtimeId && state.quotaByRuntime[runtimeId]) return state.quotaByRuntime[runtimeId];
        return { ok: false, reason: 'no-token' };
      },
      getStats: async () => null,
      onChanged: (listener) => {
        state.runtimeChangedListeners.push(listener);
        return () => {
          const i = state.runtimeChangedListeners.indexOf(listener);
          if (i >= 0) state.runtimeChangedListeners.splice(i, 1);
        };
      },
    };
    window.__emitRuntimeChanged = (ev) => {
      const payload = { ...ev, snapshot: JSON.parse(JSON.stringify(state.runtimeSnapshot)) };
      for (const listener of [...state.runtimeChangedListeners]) listener(payload);
    };

    const api = {
      boot: {
        projectsRoot: { configured: true },
        runtimes: JSON.parse(JSON.stringify(runtimeSnapshot)),
      },
      listProjects: async () => stage === 'workspace-overview'
        ? [{
          name: 'trading',
          path: '/srv/dev/trading',
          branch: null,
          worktrees: [{
            name: 'risk-fix',
            path: '/srv/dev/trading/.worktrees/risk-fix',
            branch: 'fix/risk',
          }],
          repositories: [{
            kind: 'repository',
            name: 'tradingagents',
            path: '/srv/dev/trading/tradingagents',
            branch: 'codex-subscription',
          }],
        }]
        : [{ name: 'Fixture', path: '/fixture', worktrees: [] }],
      restoreTabs: async () => stage === 'workspace-overview'
        ? [
          {
            session: 'td-shell-tradingagents',
            cwd: '/srv/dev/trading/tradingagents',
            projectPath: '/srv/dev/trading/tradingagents',
            runtimeId: null,
            name: 'Terminal',
          },
          {
            session: 'td-codex-tradingagents',
            cwd: '/srv/dev/trading/tradingagents',
            projectPath: '/srv/dev/trading/tradingagents',
            runtimeId: null,
            name: 'Crypto analysis',
          },
          {
            session: 'td-shell-daily-report',
            cwd: '/srv/dev/trading/reports/daily',
            projectPath: '/srv/dev/trading/reports/daily',
            runtimeId: null,
            name: 'Daily report',
          },
        ]
        : ${JSON.stringify(restoredTabs || [])},
      activityNow: async () => ({}),
      scrollback: async (args) => {
        state.scrollbackRequests.push(args);
        return { ok: true, text: 'scrollback output', source: 'transcript' };
      },
      renameTab: (...args) => state.renames.push(args),
      allocateSession: async (...args) => {
        state.allocations.push(args);
        return { session: 'reserved-session', suffix: 0 };
      },
      releaseSession: (session) => {
        state.releases += 1;
        state.releasedSessions.push(session);
      },
      createTerminal: (intent) => {
        state.backendStarts += 1;
        state.terminalIntents.push(intent);
      },
      killTerminal: () => { state.backendKills += 1; },
      onData: (id, callback) => {
        state.dataListeners += 1;
        state.dataCallbacks.set(id, callback);
        return () => {
          state.dataListenerCleanups += 1;
          state.dataCallbacks.delete(id);
        };
      },
      onExit: () => {
        if (stage === 'after-listener') throw new Error('expected listener failure');
        return () => {};
      },
      onTerminalDeclined: (callback) => {
        window.__declineTerminal = callback;
        return () => { window.__declineTerminal = null; };
      },
      onUpdateTerminal: (callback) => {
        window.__triggerUpdateTerminal = callback;
        return () => { window.__triggerUpdateTerminal = null; };
      },
      syncTray: (snapshot) => { state.tray = snapshot; },
      onProjectsRootLeaveRequested: (callback) => {
        state.rootLeaveSubscriptions += 1;
        state.rootLeaveDecision = callback();
        state.rootLeaveChecks += 1;
        return () => {};
      },
      getSystemStats: async () => null,
      copySelection: (text) => { state.clipboardWrites.push(text); },
      readClipboard: async () => {
        state.clipboardReads += 1;
        return 'paste from clipboard';
      },
      openExternal: (url) => { state.openedUrls.push(url); },
      resolveTerminalLinks: async ({ candidates, labels } = {}) => ({
        results: (candidates || []).map((c) => {
          const p = (c.path || '').replace(/^file:\\/\\//i, '');
          if (p.includes('main.js') || p.includes('README.md')) {
            return { exists: true, resolvedPath: p.startsWith('/') ? p : '/fixture/' + p, kind: 'file' };
          }
          return { exists: false, resolvedPath: '' };
        }),
        labelResults: (labels || []).map((l) => {
          if (l.text === 'Läs överlämningen') {
            return { exists: true, resolvedPath: '/fixture/main.js', kind: 'file', line: 9 };
          }
          return { exists: false, resolvedPath: '' };
        }),
      }),
      openTerminalFile: async (args) => {
        state.openedFiles.push(args);
        if ((args.target || '').includes('main.js')) {
          return {
            ok: true,
            mode: 'project-files',
            kind: 'file',
            projectPath: args.projectPath || '/fixture',
            projectId: 'p1',
            rootId: 'r1',
            relativePath: 'main.js',
            resolvedPath: '/fixture/main.js',
            line: args.line || null,
            column: args.column || null,
          };
        }
        if ((args.target || '').endsWith('.txt')) {
          return {
            ok: true,
            mode: 'text-viewer',
            kind: 'file',
            resolvedPath: args.target,
            content: Array.from({ length: 400 }, (_, i) => (i === 299 ? '' : 'row ' + (i + 1))).join('\\n'),
            line: args.line || null,
            endLine: args.endLine || null,
          };
        }
        return { ok: false, reason: 'blocked-executable', resolvedPath: args.target || '' };
      },
      gitBranch: async () => null,
      instructionsList: async () => (${JSON.stringify(fixture.instructionsList || null)}),
      instructionsRead: async () => (${JSON.stringify(fixture.instructionsRead || null)}),
    };
    window.api = new Proxy(api, {
      get(target, property) {
        if (property in target) return target[property];
        if (property === 'consumeProjectsRootUnloadPermit') return undefined;
        if (String(property).startsWith('on')) return events;
        return asyncNull;
      },
    });
  })();`;
}

async function createRenderer(stage, fixture = {}) {
  const window = new BrowserWindow({
    show: false,
    webPreferences: { contextIsolation: false, nodeIntegration: false, sandbox: false },
  });
  windows.push(window);
  await window.loadFile(FIXTURE, { query: { stage } });
  await window.webContents.executeJavaScript(
    [
      setup(stage, fixture),
      source('renderer/tab-order.js'),
      source('renderer/navigation.js'),
      source('renderer/terminal-links.js'),
      source('renderer/renderer.js'),
      'void 0;',
    ].join('\n'),
  );
  return window;
}

async function runGeneratedDeclineScenario() {
  const window = await createRenderer('declined-generated');
  return window.webContents.executeJavaScript(`(() => {
    const state = window.__sessionTest;
    const generated = 'td-shell-main-generated';
    const id = buildTab({ name: 'Shell', cwd: '/fixture', projectCwd: '/fixture', runtimeId: null });
    const tab = tabs.get(id);
    tab.materialized = true;
    window.__declineTerminal({ id, session: generated });
    const sessionBeforeClose = tab && tab.session;
    const close = tab && tab.tabEl.querySelector('.close');
    if (close) close.click();
    return {
      releases: state.releases,
      releasedSessions: state.releasedSessions,
      generated,
      sessionBeforeClose,
      tabsAfterClose: document.querySelectorAll('.stab:not(.ov):not(.files):not(.add)').length,
    };
  })()`);
}

async function runWorkspaceOverviewScenario() {
  const window = await createRenderer('workspace-overview');
  await waitFor(window, 'tabs.size === 3', 'restored workspace sessions');
  await window.webContents.executeJavaScript("showOverview('/srv/dev/trading')");
  const initial = await window.webContents.executeJavaScript(`(() => {
    const workspace = document.querySelector(
      '.ov-workspace[data-path="/srv/dev/trading/tradingagents"]');
    const worktree = document.querySelector(
      '.ov-workspace[data-path="/srv/dev/trading/.worktrees/risk-fix"]');
    const folder = document.querySelector(
      '.ov-workspace[data-path="/srv/dev/trading/reports/daily"]');
    return {
      projects: [...projects.keys()],
      parentSessions: sessionsOf('/srv/dev/trading').map((tab) => ({
        session: tab.session,
        cwd: tab.cwd,
        projectCwd: tab.projectCwd,
      })),
      nestedSessions: sessionsOf('/srv/dev/trading/tradingagents').length,
      workspace: workspace && {
        branch: workspace.querySelector('.ov-branch')?.textContent || '',
        sessions: workspace.querySelector('.ov-workspace-count')?.textContent || '',
      },
      worktree: worktree && {
        branch: worktree.querySelector('.ov-branch')?.textContent || '',
        sessions: worktree.querySelector('.ov-workspace-count')?.textContent || '',
      },
      folder: folder && {
        kind: folder.querySelector('.ov-kind')?.textContent || '',
        sessions: folder.querySelector('.ov-workspace-count')?.textContent || '',
      },
      sessionRows: document.querySelectorAll('.ov-row').length,
      startButtons: document.querySelectorAll('.ov-chip').length,
    };
  })()`);
  await window.webContents.executeJavaScript(`document.querySelector(
    '.ov-workspace[data-path="/srv/dev/trading/tradingagents"]')?.click()`);
  await waitFor(
    window,
    "document.querySelectorAll('.ov-row.past').length === 1",
    'workspace history',
  );
  const selected = await window.webContents.executeJavaScript(`(() => ({
    name: document.querySelector('.ov-head h2')?.textContent || '',
    activeSessions: document.querySelectorAll('.ov-row:not(.past)').length,
    earlierSessions: document.querySelectorAll('.ov-row.past').length,
    agents: [...document.querySelectorAll('.ov-chip[data-agent]')]
      .map((button) => button.dataset.agent),
    historyRequests: window.__sessionTest.historyRequests.slice(),
  }))()`);
  const back = await window.webContents.executeJavaScript(`(() => {
    document.querySelector('.ov-back')?.click();
    return {
      workspaces: document.querySelectorAll('.ov-workspace').length,
      sessionRows: document.querySelectorAll('.ov-row').length,
    };
  })()`);
  await window.webContents.executeJavaScript(`document.querySelector(
    '.ov-workspace[data-path="/srv/dev/trading/tradingagents"]')?.click()`);
  await waitFor(
    window,
    'document.querySelector(\'.ov-chip[data-agent="codex"]\') !== null',
    'Codex workspace start button',
  );
  await window.webContents.executeJavaScript(
    `document.querySelector('.ov-chip[data-agent="codex"]')?.click()`,
  );
  await waitFor(
    window,
    'window.__sessionTest.allocations.length === 1',
    'workspace session allocation',
  );
  const allocation = await window.webContents.executeJavaScript(
    'window.__sessionTest.allocations[0] || null',
  );
  return { ...initial, selected, back, allocation };
}

async function runRuntimeCapabilitiesScenario() {
  const mkDesc = (id, label, caps, options = [], tui = {}) => ({
    id,
    label,
    hint: `agent.hint.${id}`,
    installed: true,
    capabilities: {
      resume: true,
      continue: true,
      sessionStore: true,
      transcript: true,
      transcriptLinks: true,
      quota: false,
      localUsage: true,
      instructions: true,
      globalInstructions: true,
      memory: false,
      skills: true,
      plugins: false,
      pluginTrust: false,
      nativeSelection: false,
      dedupeRedraws: false,
      ...caps,
    },
    options,
    tui: {
      nativeSelection: Boolean(caps.nativeSelection),
      dedupeRedraws: Boolean(caps.dedupeRedraws),
      askingTitlePattern: null,
      ...tui,
    },
  });

  const antigravity = mkDesc(
    'antigravity',
    'Antigravity CLI',
    {
      quota: true,
      nativeSelection: true,
      dedupeRedraws: true,
    },
    [
      {
        id: 'model',
        labelKey: 'bar.model',
        order: 10,
        onDefault: 'omit',
        defaultValue: 'Orchestrator (Neon)',
      },
      {
        id: 'effort',
        labelKey: 'bar.effort',
        order: 20,
        onDefault: 'omit',
        defaultValue: 'default',
      },
    ],
  );
  const opencode = mkDesc(
    'opencode',
    'opencode',
    {
      quota: false,
      nativeSelection: false,
      sessionStore: true,
    },
    [
      {
        id: 'model',
        labelKey: 'bar.model',
        order: 10,
        onDefault: 'omit',
        defaultValue: 'anthropic/claude',
      },
    ],
  );
  const kimi = mkDesc(
    'kimi',
    'Kimi Code',
    {
      quota: true,
      nativeSelection: false,
      sessionStore: true,
    },
    [{ id: 'effort', labelKey: 'bar.effort', order: 20, onDefault: 'omit', defaultValue: 'high' }],
  );
  const droid = mkDesc(
    'droid',
    'Droid',
    {
      quota: true,
      nativeSelection: true,
      sessionStore: true,
    },
    [
      {
        id: 'autonomy',
        labelKey: 'bar.autonomy',
        order: 30,
        onDefault: 'inject',
        defaultValue: 'medium',
      },
    ],
  );

  const createdAt = Date.UTC(2026, 0, 1);
  const restoredTabs = [
    { session: 'td-antigravity-recovered', cwd: '/fixture', runtimeId: 'antigravity', createdAt },
    {
      session: 'td-antigravity-ambiguous',
      cwd: '/fixture',
      runtimeId: 'antigravity',
      createdAt: createdAt + 600_000,
    },
  ];
  const window = await createRenderer('runtime-capabilities', {
    installedAgents: [antigravity, opencode, kimi, droid],
    fallbackRuntime: 'antigravity',
    restoredTabs,
    runtimeOptions: {
      antigravity: [
        {
          id: 'model',
          labelKey: 'bar.model',
          order: 10,
          onDefault: 'omit',
          resolvedDefault: 'Orchestrator (Neon)',
          choices: [
            { id: 'default', label: 'Default', hint: null },
            { id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)', hint: null },
          ],
        },
        {
          id: 'effort',
          labelKey: 'bar.effort',
          order: 20,
          onDefault: 'omit',
          resolvedDefault: 'default',
          choices: [
            { id: 'default', label: 'Default', hint: null },
            { id: 'high', label: 'high', hint: null },
            { id: 'max', label: 'max', hint: null },
          ],
        },
      ],
      opencode: [
        {
          id: 'model',
          labelKey: 'bar.model',
          order: 10,
          onDefault: 'omit',
          resolvedDefault: 'anthropic/claude',
          choices: [{ id: 'default', label: 'Default', hint: null }],
        },
      ],
      droid: [
        {
          id: 'autonomy',
          labelKey: 'bar.autonomy',
          order: 30,
          onDefault: 'inject',
          resolvedDefault: 'medium',
          choices: [
            { id: 'default', label: 'Default', hint: null },
            { id: 'low', label: 'low', hint: null },
            { id: 'high', label: 'high', hint: null },
          ],
        },
      ],
    },
    quotaByRuntime: {
      antigravity: {
        ok: true,
        session: { pct: 42, resetsAt: Date.now() + 3600_000 },
        week: { pct: 18, resetsAt: Date.now() + 86400_000 },
        credits: { balance: 25, currency: 'USD' },
      },
      kimi: { ok: false, reason: 'no-token' },
      droid: { ok: false, reason: 'keyring-locked' },
    },
  });
  await waitFor(window, 'tabs.size === 2', 'restored Antigravity tabs');
  return window.webContents.executeJavaScript(`(async () => {
    const state = window.__sessionTest;
    const waitTick = () => new Promise((r) => setTimeout(r, 30));

    // 1. Deleted legacy renderer symbols (including duplicated reconcile helpers)
    const legacyRemoved = typeof startCmdFor === 'undefined'
      && typeof EFFORT_LEVELS === 'undefined'
      && typeof AUTONOMY_LEVELS === 'undefined'
      && typeof SELECTS_ITSELF === 'undefined'
      && typeof NO_QUOTA_AGENTS === 'undefined'
      && typeof TITLED_AGENTS === 'undefined'
      && typeof titleMatchStart === 'undefined'
      && typeof inRestoredTitleWindow === 'undefined'
      && typeof recoverTitleRow === 'undefined';

    // 2. Structured launch intent (no startCmd shell string)
    const id = buildTab({
      name: 'Antigravity CLI',
      cwd: '/fixture',
      runtimeId: 'antigravity',
      options: { model: 'gemini-4-neon-high', effort: 'high' },
    });
    const tab = tabs.get(id);
    tab.session = 'td-antigravity-fresh';
    setActive(id);
    await waitTick();
    const launchIntent = state.terminalIntents.at(-1);

    // 3. Generic Launch Options bar renders ordered options, menu selection sets pending badge,
    //    and live config change updates default label
    const optButtons = [...document.querySelectorAll('#launch-options .launch-opt-btn')]
      .map((btn) => ({ id: btn.dataset.optionId, text: btn.textContent, disabled: btn.disabled }));
    const effortBtn = document.querySelector('#launch-options .launch-opt-btn[data-option-id="effort"]');
    effortBtn.click();
    await waitTick();
    const menuItems = [...document.querySelectorAll('#launch-option-menu .menu-item')]
      .map((item) => item.dataset.value);
    document.querySelector('#launch-option-menu .menu-item[data-value="max"]').click();
    await waitTick();
    const pendingAfterPick = effortBtn.classList.contains('pending')
      && effortBtn.textContent.includes('•');

    // Read-only single-choice option (opencode) & onDefault:'inject' option (droid)
    const ocId = buildTab({ name: 'opencode', cwd: '/fixture', runtimeId: 'opencode' });
    const ocTab = tabs.get(ocId);
    ocTab.session = 'td-opencode-1';
    setActive(ocId);
    await waitTick();
    const ocOptBtn = document.querySelector('#launch-options .launch-opt-btn[data-option-id="model"]');
    const ocReadOnly = Boolean(ocOptBtn && ocOptBtn.disabled && ocOptBtn.textContent.includes('anthropic/claude'));
    // Live config change updates opencode default label
    state.runtimeOptions.opencode[0].resolvedDefault = 'openai/gpt-5';
    window.__emitRuntimeChanged({ kind: 'config', runtimeId: 'opencode', defaults: { model: 'openai/gpt-5' } });
    await waitTick();
    const ocUpdatedLive = Boolean(document.querySelector('#launch-options .launch-opt-btn[data-option-id="model"]')?.textContent.includes('openai/gpt-5'));

    // Non-quota runtime (opencode) hides all quota meters
    const ocQuotaHidden = document.getElementById('m-session').classList.contains('hidden')
      && document.getElementById('m-week').classList.contains('hidden')
      && document.getElementById('m-credits').classList.contains('hidden');

    // Droid onDefault:'inject' option shows Default (medium)
    const droidId = buildTab({ name: 'Droid', cwd: '/fixture', runtimeId: 'droid' });
    setActive(droidId);
    await waitTick();
    const droidAutonomyText = document.querySelector('#launch-options .launch-opt-btn[data-option-id="autonomy"]')?.textContent || '';

    // 4. Plain login shell session (runtimeId: null) hides launch options & quota meters
    const shellId = buildTab({ name: 'Shell', cwd: '/fixture', runtimeId: null });
    const shellTab = tabs.get(shellId);
    shellTab.session = 'td-shell-1';
    const quotaCountBeforeShell = state.quotaRequests.length;
    setActive(shellId);
    await waitTick();
    const shellLaunchIntent = state.terminalIntents.at(-1);
    const shellNoOptions = document.querySelectorAll('#launch-options .launch-opt-btn').length === 0;
    const shellQuotaHidden = document.getElementById('m-session').classList.contains('hidden')
      && document.getElementById('m-week').classList.contains('hidden')
      && document.getElementById('m-credits').classList.contains('hidden')
      && state.quotaRequests.length === quotaCountBeforeShell;

    // 5. Quota-capable runtime live meters (Antigravity) & unavailable dashed meters (Kimi, no Claude local fallback)
    setActive(id);
    await waitTick();
    const agyQuotaLive = !document.getElementById('m-session').classList.contains('hidden')
      && document.querySelector('#m-session .m-val').textContent === '42%'
      && document.querySelector('#m-week .m-val').textContent === '18%'
      && !document.getElementById('m-credits').classList.contains('hidden');

    const kimiId = buildTab({ name: 'Kimi Code', cwd: '/fixture', runtimeId: 'kimi' });
    const kimiTab = tabs.get(kimiId);
    kimiTab.session = 'td-kimi-1';
    setActive(kimiId);
    await waitTick();
    const kimiUnavailable = !document.getElementById('m-session').classList.contains('hidden')
      && document.querySelector('#m-session .m-val').textContent === '–'
      && document.getElementById('m-session').title.includes('Kimi Code')
      && document.getElementById('m-session').title.includes('bar.reason.no-token');

    // 5b. Credit readout hides while switching, drops late out-of-order replies, and formats unlimited/stale/currency balances
    const origGetQuota = window.runtimes.getQuota;
    const deferredQuota = [];
    window.runtimes.getQuota = (runtimeId) => new Promise((resolve) => {
      deferredQuota.push({ runtimeId, resolve });
    });
    const creditsEl = document.getElementById('m-credits');
    const creditsVal = creditsEl.querySelector('.m-val');

    setActive(id);
    while (deferredQuota.length > 0) {
      deferredQuota.shift().resolve({ ok: true, credits: { balance: 1234.5 } });
    }
    await waitTick();
    const creditFormattedNumber = !creditsEl.classList.contains('hidden')
      && creditsVal.textContent === '1,235'
      && creditsEl.title.includes('Antigravity');

    const pLateAgy = refreshLimits();
    const lateAgyReq = deferredQuota.pop();
    setActive(droidId);
    const hiddenWhileSwitching = creditsEl.classList.contains('hidden');
    // Resolve the newer Droid request before the earlier Antigravity reply
    while (deferredQuota.length > 0) {
      deferredQuota.shift().resolve({ ok: true, stale: true, credits: { balance: 0, currency: 'USD' } });
    }
    await waitTick();
    const droidStaleZero = !creditsEl.classList.contains('hidden')
      && creditsVal.textContent === 'USD\u00a00'
      && creditsEl.title.includes('Droid')
      && creditsEl.title.includes('bar.creditsTitleStale');
    lateAgyReq.resolve({ ok: true, credits: { balance: 9999 } });
    await pLateAgy;
    const droppedLateReply = creditsVal.textContent === 'USD\u00a00';

    const pUnlimited = refreshLimits();
    deferredQuota.pop().resolve({ ok: true, credits: { unlimited: true } });
    await pUnlimited;
    const creditUnlimited = !creditsEl.classList.contains('hidden') && creditsVal.textContent === '∞';

    const pFailed = refreshLimits();
    deferredQuota.pop().resolve({ ok: false, reason: 'no-token' });
    await pFailed;
    const creditHiddenOnFail = creditsEl.classList.contains('hidden') && creditsVal.textContent === '';
    window.runtimes.getQuota = origGetQuota;

    // 6. Overview with no focused session follows active Project's selected runtime
    state.runtimeSnapshot.byProject['/fixture'] = 'antigravity';
    window.__emitRuntimeChanged({ kind: 'selection', projectPath: '/fixture', runtimeId: 'antigravity' });
    showOverview('/fixture');
    await waitTick();
    const overviewFollowsAgy = !document.getElementById('m-session').classList.contains('hidden')
      && document.querySelector('#m-session .m-val').textContent === '42%';
    state.runtimeSnapshot.byProject['/fixture'] = null;
    window.__emitRuntimeChanged({ kind: 'selection', projectPath: '/fixture', runtimeId: null });
    await waitTick();
    const overviewHidesForShellProject = document.getElementById('m-session').classList.contains('hidden');

    // 7. Native selection driven by capabilities.nativeSelection
    const agyTerm = new window.Terminal();
    loadTerminalAddons(agyTerm, tab.tabEl, document.createElement('div'), 'antigravity');
    const nativeMouse = !agyTerm._core._selectionService.shouldForceSelection();
    const ocTerm = new window.Terminal();
    loadTerminalAddons(ocTerm, ocTab.tabEl, document.createElement('div'), 'opencode');
    const forcedMouse = ocTerm._core._selectionService.shouldForceSelection();

    // 8. Title sync & agentSession binding delegates to RuntimeBridge.reconcileSessions()
    //    and works for antigravity, opencode, AND kimi!
    const historyCallsBeforeTitles = state.historyRequests.length;
    const reconcileCallsBeforeTitles = state.reconcileRequests.length;
    const freshRow = { runtimeId: 'antigravity', id: 'new-conversation', born: tab.bornAt + 1000, title: null };
    const oldRow = { runtimeId: 'antigravity', id: 'old-conversation', born: ${createdAt} + 66_000,
      title: 'Title from an existing conversation' };
    const ocRow = { runtimeId: 'opencode', id: 'oc-conv-1', born: ocTab.bornAt + 500, title: 'opencode refactor' };
    const kimiRow = { runtimeId: 'kimi', id: 'kimi-conv-1', born: kimiTab.bornAt + 500, title: 'Kimi analysis' };
    state.historyRows = [
      freshRow,
      oldRow,
      ocRow,
      kimiRow,
      { ...oldRow, id: 'unrelated-later', born: ${createdAt} + 240_000 },
      { ...oldRow, id: 'ambiguous-a', born: ${createdAt} + 601_000 },
      { ...oldRow, id: 'ambiguous-b', born: ${createdAt} + 602_000 },
    ];
    await refreshTitles();
    const rememberedWhileUntitled = tab.agentSession === freshRow.id && tab.name === 'Antigravity CLI';
    const opencodeTitled = ocTab.agentSession === 'oc-conv-1' && ocTab.name === 'opencode refactor';
    const kimiTitled = kimiTab.agentSession === 'kimi-conv-1' && kimiTab.name === 'Kimi analysis';
    freshRow.title = 'Generated Antigravity title';
    await refreshTitles();
    const usedReconcileBridge = state.reconcileRequests.length > reconcileCallsBeforeTitles
      && state.historyRequests.length === historyCallsBeforeTitles;
    const freshTitle = tab.tabEl.querySelector('.label').textContent;
    const persisted = state.renames.some(([session, name, sid]) =>
      session === tab.session && name === freshRow.title && sid === freshRow.id);
    const restored = [...tabs.values()].find((t) => t.session === 'td-antigravity-recovered');
    const recovered = !restored.materialized && restored.name === oldRow.title
      && restored.agentSession === oldRow.id;
    const ambiguous = [...tabs.values()].find((t) => t.session === 'td-antigravity-ambiguous');
    const ambiguousUntitled = !ambiguous.agentSession && ambiguous.name === 'Antigravity CLI';

    // 8b. Agent menu changes project runtime ONLY for unmaterialized/new sessions,
    //     preserving an already-materialized session's runtimeId, Launch Options, quota, and scrollback!
    setActive(id);
    await waitTick();
    const unmatId = buildTab({ name: 'Fixture idle', cwd: '/fixture', runtimeId: 'antigravity' });
    const unmatTab = tabs.get(unmatId);
    const origOptionsBeforeSwitch = { ...(tab.options || {}) };
    document.getElementById('agent-btn').click();
    await waitTick();
    const ocMenuItem = document.querySelector('#agent-menu .menu-item[data-runtime="opencode"]');
    ocMenuItem.click();
    await waitTick();
    const toastAfterAgentSwitch = document.getElementById('toast')?.textContent || '';
    await openHistory();
    await waitTick();
    const scrollbackReqAfterSwitch = state.scrollbackRequests.at(-1);
    closeHistory();
    const runningRuntimePreserved = tab.runtimeId === 'antigravity'
      && tab.options?.model === origOptionsBeforeSwitch.model
      && [...document.querySelectorAll('#launch-options .launch-opt-btn')].map((b) => b.dataset.optionId).join(',') === 'model,effort'
      && !document.getElementById('m-session').classList.contains('hidden')
      && document.querySelector('#m-session .m-val').textContent === '42%'
      && scrollbackReqAfterSwitch?.runtimeId === 'antigravity'
      && toastAfterAgentSwitch.includes('toast.agentLater');
    const unmatUpdatedToOpencode = unmatTab.runtimeId === 'opencode';
    const nextSessionId = await newSession('/fixture');
    await waitTick();
    const nextSessionTab = nextSessionId ? tabs.get(nextSessionId) : null;
    const newSessionUsesOpencode = Boolean(nextSessionTab && nextSessionTab.runtimeId === 'opencode');

    // 9. Internal update terminal sends internalTask instead of raw shell command
    if (window.__triggerUpdateTerminal) window.__triggerUpdateTerminal({ task: 'update-install' });
    await waitTick();
    const updateIntent = state.terminalIntents.at(-1);

    // 10. Allocation failure blocks unreserved start
    const starts = state.backendStarts;
    const oldTabCount = tabs.size;
    window.api.allocateSession = async () => null;
    const failedStart = await newSession('/fixture', 'antigravity');
    const blockedUnreservedStart = failedStart === null && tabs.size === oldTabCount
      && state.backendStarts === starts;

    return {
      legacyRemoved,
      launchIntent,
      optButtons,
      menuItems,
      pendingAfterPick,
      optionWrites: state.optionWrites,
      ocReadOnly,
      ocUpdatedLive,
      ocQuotaHidden,
      droidAutonomyText,
      shellLaunchIntent,
      shellNoOptions,
      shellQuotaHidden,
      agyQuotaLive,
      kimiUnavailable,
      creditFormattedNumber,
      hiddenWhileSwitching,
      droidStaleZero,
      droppedLateReply,
      creditUnlimited,
      creditHiddenOnFail,
      overviewFollowsAgy,
      overviewHidesForShellProject,
      nativeMouse,
      forcedMouse,
      rememberedWhileUntitled,
      opencodeTitled,
      kimiTitled,
      usedReconcileBridge,
      freshTitle,
      persisted,
      recovered,
      ambiguousUntitled,
      runningRuntimePreserved,
      unmatUpdatedToOpencode,
      newSessionUsesOpencode,
      updateIntent,
      blockedUnreservedStart,
    };
  })()`);
}

async function runSettingsDefaultRuntimeScenario() {
  const settingsHtml = source('renderer/settings.html')
    .replace('<head>', `<head><base href="${pathToFileURL(path.join(ROOT, 'renderer/')).href}">`)
    .replace(/\s*<meta http-equiv="Content-Security-Policy"[\s\S]*?\/>/i, '')
    .replace(/\s*<link[^>]*\/>/gi, '')
    .replace(/\s*<script[^>]*><\/script>/gi, '');
  const settingsFixture = path.join(PROFILE, 'settings.html');
  fs.writeFileSync(settingsFixture, settingsHtml);

  const win = new BrowserWindow({
    show: false,
    webPreferences: { contextIsolation: false, nodeIntegration: false, sandbox: false },
  });
  windows.push(win);
  await win.loadFile(settingsFixture);
  await win.webContents.executeJavaScript(
    `(() => {
    const state = window.__settingsTest = { defaultCalls: [], listeners: [] };
    let currentDefault = null;
    const snap = () => ({
      installed: [
        { id: 'claude', label: 'Claude Code' },
        { id: 'codex', label: 'Codex' },
      ],
      catalog: [
        { id: 'claude', label: 'Claude Code' },
        { id: 'codex', label: 'Codex' },
      ],
      defaultRuntime: currentDefault,
      fallbackRuntime: currentDefault || 'claude',
    });
    window.t = (key, vars) => vars ? key + ':' + JSON.stringify(vars) : key;
    window.ui = { onChange() {} };
    window.TabDeskRootChange = { bindPicker() {} };
    window.runtimes = {
      bootSnapshot: async () => snap(),
      setDefaultRuntime: async (id) => {
        state.defaultCalls.push(id);
        currentDefault = id;
        return { ok: true, defaultRuntime: id, fallbackRuntime: id || 'claude' };
      },
      getStats: async () => ({ total: { tokens: 0, msgs: 0, days: 0 }, week: { tokens: 0, msgs: 0 }, today: { msgs: 0 }, byRuntime: {} }),
      onChanged: (cb) => { state.listeners.push(cb); return () => {}; },
    };
    window.api = {
      boot: { settings: { theme: 'system', language: 'system', glow: true }, projectsRoot: { path: '/fixture' }, runtimes: snap() },
      listThemes: async () => [{ id: 'system', name: 'System' }],
      listLanguages: async () => [{ code: 'en', name: 'English' }],
      keyState: async () => ({ available: false, has: false }),
      getSyncConfig: async () => ({ host: '', port: 22, user: '', remotePath: '', authMethod: 'key', keyPath: '', hasSecret: false, secretAvailable: true }),
      onSyncEvent: () => () => {},
      close: () => {},
    };
  })();\n` +
      source('renderer/settings.js') +
      '\nvoid 0;',
  );

  return win.webContents.executeJavaScript(`(async () => {
    await new Promise((r) => setTimeout(r, 30));
    const sel = document.getElementById('st-default-runtime');
    const options = [...sel.options].map((o) => ({ value: o.value, text: o.textContent }));
    sel.value = 'codex';
    sel.dispatchEvent(new Event('change'));
    await new Promise((r) => setTimeout(r, 30));
    // Live external update via RuntimeBridge.onChanged
    for (const cb of window.__settingsTest.listeners) {
      cb({ kind: 'defaultRuntime', runtimeId: 'claude', snapshot: {
        installed: [{ id: 'claude', label: 'Claude Code' }, { id: 'codex', label: 'Codex' }],
        catalog: [{ id: 'claude', label: 'Claude Code' }, { id: 'codex', label: 'Codex' }],
        defaultRuntime: 'claude',
        fallbackRuntime: 'claude',
      } });
    }
    await new Promise((r) => setTimeout(r, 10));
    return {
      options,
      defaultCalls: window.__settingsTest.defaultCalls,
      valueAfterLiveChange: sel.value,
    };
  })()`);
}

async function runProjectStatusScenario() {
  const window = await createRenderer('project-status');
  await waitFor(window, "projects.has('/fixture')", 'fixture project');
  return window.webContents.executeJavaScript(`(async () => {
    showOverview('/fixture');
    const doneId = buildTab({ name: 'Done', cwd: '/fixture', projectCwd: '/fixture' });
    const busyId = buildTab({ name: 'Busy', cwd: '/fixture', projectCwd: '/fixture' });
    const done = tabs.get(doneId);
    done.doneAt = Date.now() - 1000;
    renderProject('/fixture');

    markActivity(busyId, 30);
    const during = projects.get('/fixture').el.className;
    await new Promise((resolve) => setTimeout(resolve, 80));
    const after = projects.get('/fixture').el.className;

    done.doneAt = 0;
    tabs.get(busyId).doneAt = 0;
    renderProject('/fixture');
    const watchedId = buildTab({ name: 'Watched', cwd: '/fixture', projectCwd: '/fixture' });
    const watched = tabs.get(watchedId);
    materialize(watched);
    pinned.add(watchedId);
    markActivity(watchedId, 30);
    const watchedDuring = projects.get('/fixture').el.className;
    clearTabFlag(tabs.get(watchedId));
    const watchedAfterOpen = projects.get('/fixture').el.className;
    await new Promise((resolve) => setTimeout(resolve, 80));
    const watchedAfter = projects.get('/fixture').el.className;

    watched.session = 'td-watched';
    markActivity(watchedId, 30);
    applyActivity({ 'td-watched': { at: 1, asking: true, cwd: '/fixture' } });
    markActivity(watchedId, 30);
    const watchedQuestion = projects.get('/fixture').el.className;
    if (window.__sessionTest.titleListener) window.__sessionTest.titleListener('⠼ fixture');
    markActivity(watchedId, 30);
    const watchedAnswered = projects.get('/fixture').el.className;
    if (window.__sessionTest.titleListener) {
      window.__sessionTest.titleListener('[ ! ] Action Required | fixture');
    }
    markActivity(watchedId, 30);
    const watchedSecondQuestion = projects.get('/fixture').el.className;

    clearTimeout(watched.idleTimer);
    watched.busy = false;
    watched.tabEl.classList.remove('busy');
    pinned.delete(watchedId);
    renderProject('/fixture');
    const pinId = buildTab({ name: 'Pin', cwd: '/fixture', projectCwd: '/fixture' });
    const pin = tabs.get(pinId);
    pin.materialized = true;
    pin.doneAt = Date.now();
    pin.tabEl.classList.add('done');
    renderProject('/fixture');
    pinSession(pinId);
    const pinnedState = projects.get('/fixture').el.className;
    const pinnedDoneAt = pin.doneAt;

    const overflow = [pinId];
    for (let i = 1; i < MAX_PANELS; i += 1) {
      const id = buildTab({ name: 'Pin ' + (i + 1), cwd: '/fixture', projectCwd: '/fixture' });
      pinned.add(id);
      overflow.push(id);
    }
    activeId = watchedId;
    applyLayout();
    const hidden = tabs.get(overflow[overflow.length - 1]);
    hidden.doneAt = Date.now();
    hidden.tabEl.classList.add('done');
    renderProject('/fixture');
    activeId = null;
    applyLayout();
    const reenteredDoneAt = hidden.doneAt;

    for (const id of overflow) {
      const tab = tabs.get(id);
      tab.doneAt = 0;
      tab.tabEl.classList.remove('done');
      pinned.delete(id);
    }
    renderProject('/fixture');
    const closeId = buildTab({ name: 'Close', cwd: '/fixture', projectCwd: '/fixture' });
    const closed = tabs.get(closeId);
    pinned.add(closeId);
    markActivity(closeId, 30);
    closeTab(closeId);
    await new Promise((resolve) => setTimeout(resolve, 80));
    return {
      during, after, watchedDuring, watchedAfterOpen, watchedAfter,
      watchedQuestion, watchedAnswered, watchedSecondQuestion,
      pinnedState, pinnedDoneAt, reenteredDoneAt, closedDoneAt: closed.doneAt,
    };
  })()`);
}

async function runProjectRecencyScenario() {
  const window = await createRenderer('project-recency');
  await waitFor(window, "projects.has('/fixture')", 'fixture project');
  return window.webContents.executeJavaScript(`(async () => {
    let now = 1800000000000;
    Date.now = () => now;
    const olderId = buildTab({ name: 'Older', cwd: '/fixture', projectCwd: '/fixture' });
    const recentId = buildTab({ name: 'Recent', cwd: '/fixture', projectCwd: '/fixture' });
    const older = tabs.get(olderId);
    const recent = tabs.get(recentId);
    older.doneAt = now - 120 * 60000;
    recent.doneAt = now - 5 * 60000;
    renderWait(older);
    renderWait(recent);
    renderProject('/fixture');
    const badge = () => projects.get('/fixture').el.querySelector('.wait');
    const latestWaiting = badge().textContent;
    const sessionWaits = [older, recent].map(t => t.tabEl.querySelector('.wait').textContent);
    const projectTitle = badge().title;
    const sessionTitle = recent.tabEl.querySelector('.wait').title;

    older.session = 'td-older';
    recent.session = 'td-recent';
    applyActivity({
      'td-older': { at: older.doneAt / 1000 },
      'td-recent': { at: recent.doneAt / 1000 },
    });
    recent.doneAt = 0;
    renderProject('/fixture');
    const restored = badge().textContent;
    const baselineQuiet = !older.busy && !recent.busy;
    applyActivity({
      'td-older': { at: older.doneAt / 1000 },
      'td-recent': { at: (now - 2 * 60000) / 1000 },
    });
    const latestOutput = badge().textContent;
    await new Promise((resolve) => setTimeout(resolve, POLL_IDLE_MS + 100));
    const latestQuiet = badge().textContent;
    window.api.sessionAsking = async () => true;
    markActivity(recentId, 20, now - 2 * 60000);
    await new Promise((resolve) => setTimeout(resolve, 80));
    const screenAsking = badge().textContent === '2m' && !!recent.askingAt && !recent.busy;
    window.api.sessionAsking = async () => false;
    recent.materialized = true;
    setActive(recentId);
    const selected = badge().textContent;
    now += 2 * 60000;
    tickClock();
    const selectedLater = badge().textContent;

    older.materialized = true;
    pinned.add(olderId);
    applyLayout();
    now += 3 * 60000;
    focusVisibleTerminal(olderId);
    const focused = badge().textContent;
    now += 4 * 60000;
    tickClock();
    const token = navigation.next();
    const refocused = !focusVisibleTerminal(olderId)
      && badge().textContent === '0m' && navigation.isCurrent(token);

    buildProject({ name: 'Blocked', path: '/blocked', worktrees: [] });
    const blockedId = buildTab({ name: 'Blocked', cwd: '/blocked', projectCwd: '/blocked' });
    const blocked = tabs.get(blockedId);
    blocked.session = 'td-blocked';
    applyActivity({ 'td-blocked': { at: (now - 20 * 60000) / 1000, asking: true } });
    const blockedAt = blocked.askingAt;
    now += 60000;
    applyActivity({ 'td-blocked': { at: now / 1000, asking: true } });
    tickClock();
    const animationQuiet = projects.get('/blocked').el.querySelector('.wait').textContent === '21m'
      && blocked.askingAt === blockedAt && !blocked.busy;
    return {
      latestWaiting, sessionWaits, projectTitle, sessionTitle,
      restored, baselineQuiet, latestOutput, latestQuiet, screenAsking,
      selected, selectedLater, focused, refocused, animationQuiet,
    };
  })()`);
}

async function runIdleActivityScenario() {
  const window = await createRenderer('idle-activity');
  return window.webContents.executeJavaScript(`(async () => {
    const state = window.__sessionTest;
    const id = buildTab({ name: 'Idle', cwd: '/fixture', projectCwd: '/fixture' });
    const tab = tabs.get(id);
    tab.session = 'td-idle';
    materialize(tab);
    const poll = (at) => applyActivity({ 'td-idle': { at, asking: false, cwd: '/fixture' } });
    const waitingSince = Date.now() - 600000;
    tab.doneAt = waitingSince;
    tab.tabEl.classList.add('done');
    renderWait(tab);
    renderProject('/fixture');
    poll(100);
    const baselineQuiet = !tab.busy && tab.doneAt === waitingSince;
    const projectTime = projects.get('/fixture').el.querySelector('.wait').textContent;
    state.dataCallbacks.get(id)('\\x1b[?25l\\x1b[HReady\\x1b[K\\r\\n\\x1b[?25h');
    poll(100);
    const redrawQuiet = !tab.busy && tab.doneAt === waitingSince
      && tab.tabEl.querySelector('.wait').textContent === '10m'
      && projects.get('/fixture').el.querySelector('.wait').textContent === projectTime;

    poll(101);
    const newOutputBusy = tab.busy && !tab.doneAt;
    await new Promise((resolve) => setTimeout(resolve, POLL_IDLE_MS + 100));
    const finishedAt = tab.doneAt;
    const finished = !tab.busy && !!finishedAt;
    state.dataCallbacks.get(id)('\\x1b]0;fixture\\x07');
    poll(101);
    const finishPreserved = !tab.busy && tab.doneAt === finishedAt;

    pinned.add(id);
    clearTabFlag(tab);
    poll(102);
    const watchedBusy = tab.busy && !tab.doneAt;
    await new Promise((resolve) => setTimeout(resolve, POLL_IDLE_MS + 100));
    const watchedQuiet = !tab.busy && !tab.doneAt && !tab.askingAt;
    pinned.delete(id);
    poll(102);
    const switchQuiet = !tab.busy && !tab.doneAt;

    const restoredId = buildTab({ name: 'Restored', cwd: '/fixture', projectCwd: '/fixture' });
    const restored = tabs.get(restoredId);
    restored.session = 'td-restored-idle';
    applyActivity({ 'td-restored-idle': { at: 200 } });
    const restoredBaselineQuiet = !restored.busy && !restored.doneAt;
    applyActivity({ 'td-restored-idle': { at: 201 } });
    const restoredBusy = restored.busy;
    clearTimeout(restored.idleTimer);

    const shellId = buildTab({ name: 'Plain shell', cwd: '/fixture', projectCwd: '/fixture' });
    const shell = tabs.get(shellId);
    materialize(shell);
    state.dataCallbacks.get(shellId)('new output\\r\\n');
    const plainOutputBusy = shell.busy;
    clearTimeout(shell.idleTimer);
    shell.busy = false;
    shell.session = 'td-unconfirmed';
    state.dataCallbacks.get(shellId)('output without a tmux pane\\r\\n');
    const unconfirmedOutputBusy = shell.busy;
    clearTimeout(shell.idleTimer);
    return {
      baselineQuiet, redrawQuiet, newOutputBusy, finished, finishPreserved,
      watchedBusy, watchedQuiet, switchQuiet, restoredBaselineQuiet, restoredBusy,
      plainOutputBusy, unconfirmedOutputBusy,
    };
  })()`);
}

async function runScenario(stage) {
  const window = await createRenderer(stage);
  await waitFor(window, "document.querySelector('.ov-workspace') !== null", 'overview workspace');
  await window.webContents.executeJavaScript("document.querySelector('.ov-workspace').click();");
  await waitFor(window, "document.querySelector('.ov-chip') !== null", 'overview start chip');
  await window.webContents.executeJavaScript("document.querySelector('.ov-chip').click();");
  await waitFor(window, 'window.__sessionTest.releases === 1', 'failed start release');
  await new Promise((resolve) => setTimeout(resolve, 30));

  return await window.webContents.executeJavaScript(`(() => {
      const state = window.__sessionTest;
      const rootUnload = new Event('beforeunload', { cancelable: true });
      window.dispatchEvent(rootUnload);
      const nextUnload = new Event('beforeunload', { cancelable: true });
      window.dispatchEvent(nextUnload);
      const beforeClose = {
        tabs: document.querySelectorAll('.stab:not(.ov):not(.files):not(.add)').length,
        terminalPanels: document.querySelectorAll('#panels > .panel:not(.overview):not(.files-test)').length,
        projectCount: document.querySelector('.tab.project .count').textContent,
        overviewShown: document.querySelector('.overview').classList.contains('shown'),
        trayTabs: state.tray ? state.tray.tabs.length : -1,
        rootUnloadPrevented: rootUnload.defaultPrevented,
        nextUnloadPrevented: nextUnload.defaultPrevented,
      };
      const close = document.querySelector('.stab .close');
      if (close) close.click();
      return new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => {
        resolve({
          releases: state.releases,
          terminalDisposes: state.terminalDisposes,
          selectionDisposes: state.selectionDisposes,
          observerDisconnects: state.observerDisconnects,
          backendStarts: state.backendStarts,
          backendKills: state.backendKills,
          dataListenerCleanups: state.dataListenerCleanups,
          rootLeaveSubscriptions: state.rootLeaveSubscriptions,
          rootLeaveChecks: state.rootLeaveChecks,
          rootLeaveDecision: state.rootLeaveDecision,
          beforeClose,
          tabsAfterClose: document.querySelectorAll('.stab:not(.ov):not(.files):not(.add)').length,
        });
      })));
    })()`);
}

async function runAddonScenario(agent = 'codex') {
  const window = await createRenderer('addons', {
    installedAgents: [
      {
        id: 'codex',
        label: 'Codex',
        installed: true,
        capabilities: { nativeSelection: false },
        options: [],
        tui: { nativeSelection: false, dedupeRedraws: false, askingTitlePattern: null },
      },
      {
        id: 'claude',
        label: 'Claude Code',
        installed: true,
        capabilities: { nativeSelection: true },
        options: [],
        tui: { nativeSelection: true, dedupeRedraws: false, askingTitlePattern: null },
      },
    ],
  });
  return window.webContents.executeJavaScript(`(async () => {
    const state = window.__sessionTest;
    const tabEl = document.createElement('div');
    tabEl.className = 'stab';
    const termEl = document.createElement('div');
    document.body.append(tabEl, termEl);
    const term = new Terminal({ fontFamily: '"Fira Code", monospace' });
    term.open(termEl);
    if (typeof loadTerminalAddons === 'function') {
      await loadTerminalAddons(term, tabEl, termEl, ${JSON.stringify(agent)});
    }
    if (state.webLinkHandler) {
      state.webLinkHandler(new MouseEvent('click'), 'https://example.com/docs');
    }

    term.selection = 'mouse selection';
    termEl.dispatchEvent(new MouseEvent('mouseup', { button: 0, bubbles: true }));
    const copiesAfterMouseSelection = state.clipboardWrites.length;

    let clipboardRead = null;
    if (state.clipboardBase64 && state.clipboardProvider) {
      const decoded = state.clipboardBase64.decodeText(btoa('safe\\u0000text\\nnext'));
      state.clipboardProvider.writeText('c', decoded);
      const oversized = 'A'.repeat(100 * 1024 + 1);
      state.clipboardProvider.writeText('c', state.clipboardBase64.decodeText(oversized));
      clipboardRead = state.clipboardProvider.readText('c');
    }

    const plainPastePassesThrough = state.keyHandler && state.keyHandler({
      type: 'keydown', code: 'KeyV', ctrlKey: true, shiftKey: false,
      altKey: false, metaKey: false,
    });
    const shiftedPasteHandled = state.keyHandler && state.keyHandler({
      type: 'keydown', code: 'KeyV', ctrlKey: true, shiftKey: true,
      altKey: false, metaKey: false,
    });
    await Promise.resolve();
    if (state.progressListener) state.progressListener({ state: 1, value: 42 });
    const progress = {
      value: tabEl.style.getPropertyValue('--progress'),
      active: tabEl.classList.contains('progress'),
    };
    if (state.progressListener) state.progressListener({ state: 0, value: 0 });
    const progressCleared = !tabEl.classList.contains('progress')
      && tabEl.style.getPropertyValue('--progress') === '';

    if (state.webglContextLoss) state.webglContextLoss();
    return {
      loadedAddons: state.loadedAddons,
      unicodeVersion: term.unicode.activeVersion,
      imageOptions: state.imageOptions,
      openedUrls: state.openedUrls,
      clipboardWrites: state.clipboardWrites,
      clipboardRead,
      clipboardReads: state.clipboardReads,
      pastes: state.pastes,
      copiesAfterMouseSelection,
      selectionSubscriptions: state.selectionSubscriptions,
      plainPastePassesThrough,
      shiftedPasteHandled,
      forceSelection: term._core._selectionService.shouldForceSelection(),
      progress,
      progressCleared,
      webglDisposes: state.webglDisposes,
      characterJoiners: state.characterJoiners,
    };
  })()`);
}

function checkAddonScenario(addons, claudeAddons) {
  ok(
    'official addons are loaded with Unicode 11 and a ligature joiner',
    [
      'TestWebLinksAddon',
      'TestClipboardAddon',
      'TestImageAddon',
      'TestProgressAddon',
      'TestUnicode11Addon',
    ].every((name) => addons.loadedAddons.includes(name)) &&
      !addons.loadedAddons.includes('TestWebglAddon') &&
      addons.unicodeVersion === '11' &&
      addons.characterJoiners === 1,
    JSON.stringify(addons),
  );
  ok(
    'plain web links use the validated external-link bridge',
    addons.openedUrls.length === 1 && addons.openedUrls[0] === 'https://example.com/docs',
    JSON.stringify(addons),
  );
  ok(
    'OSC 52 writes are sanitized and cannot read or clear the clipboard',
    addons.clipboardWrites.length === 2 &&
      addons.clipboardWrites[1] === 'safetext\nnext' &&
      addons.clipboardRead === '',
    JSON.stringify(addons),
  );
  ok(
    'terminal mouse selection copies and Ctrl+V pastes',
    addons.copiesAfterMouseSelection === 1 &&
      addons.clipboardWrites[0] === 'mouse selection' &&
      addons.selectionSubscriptions === 0 &&
      addons.plainPastePassesThrough === false &&
      addons.shiftedPasteHandled === false &&
      addons.clipboardReads === 2 &&
      JSON.stringify(addons.pastes) ===
        JSON.stringify(['paste from clipboard', 'paste from clipboard']),
    JSON.stringify(addons),
  );
  ok(
    'ordinary terminals select in xterm while self-selecting TUIs keep their mouse',
    addons.forceSelection === true && claudeAddons.forceSelection === false,
    JSON.stringify({ codex: addons.forceSelection, claude: claudeAddons.forceSelection }),
  );
  ok(
    'images are capped, progress is visible, and WebGL stays disabled',
    addons.imageOptions?.pixelLimit === 4194304 &&
      addons.imageOptions.storageLimit === 16 &&
      addons.imageOptions.sixelSizeLimit === 8388608 &&
      addons.imageOptions.iipSizeLimit === 8388608 &&
      addons.progress.value === '42%' &&
      addons.progress.active &&
      addons.progressCleared &&
      addons.webglDisposes === 0,
    JSON.stringify(addons),
  );
}

app.whenReady().then(async () => {
  try {
    const html = source('renderer/index.html')
      .replace('<head>', `<head><base href="${pathToFileURL(path.join(ROOT, 'renderer/')).href}">`)
      .replace(/\s*<meta http-equiv="Content-Security-Policy"[\s\S]*?\/>/i, '')
      .replace(/\s*<link[^>]*\/>/gi, '')
      .replace(/\s*<script[^>]*><\/script>/gi, '');
    fs.writeFileSync(FIXTURE, html);
    console.log('== RuntimeBridge renderer capabilities ==');
    const caps = await runRuntimeCapabilitiesScenario();
    ok(
      'renderer deletes legacy startCmdFor and hardcoded runtime tables',
      caps.legacyRemoved,
      JSON.stringify(caps.legacyRemoved),
    );
    ok(
      'materialize sends structured launch intent without raw shell startCmd',
      caps.launchIntent?.runtimeId === 'antigravity' &&
        caps.launchIntent?.cwd === '/fixture' &&
        caps.launchIntent?.options?.model === 'gemini-4-neon-high' &&
        caps.launchIntent?.options?.effort === 'high' &&
        caps.launchIntent?.startCmd === undefined,
      JSON.stringify(caps.launchIntent),
    );
    ok(
      'generic Launch Options bar renders ordered options, handles menu picks, and marks pending on live session',
      caps.optButtons.map((b) => b.id).join(',') === 'model,effort' &&
        caps.menuItems.join(',') === 'default,high,max' &&
        caps.pendingAfterPick &&
        caps.optionWrites.some(
          (w) => w.runtimeId === 'antigravity' && w.optionId === 'effort' && w.value === 'max',
        ),
      JSON.stringify({
        optButtons: caps.optButtons,
        menuItems: caps.menuItems,
        pendingAfterPick: caps.pendingAfterPick,
        optionWrites: caps.optionWrites,
      }),
    );
    ok(
      'single-choice option is read-only and updates live on runtimes:changed config event',
      caps.ocReadOnly && caps.ocUpdatedLive,
      JSON.stringify({ ocReadOnly: caps.ocReadOnly, ocUpdatedLive: caps.ocUpdatedLive }),
    );
    ok(
      'onDefault:inject option displays resolved default value',
      caps.droidAutonomyText.includes('medium'),
      JSON.stringify(caps.droidAutonomyText),
    );
    ok(
      'plain login shell session (runtimeId: null) hides Launch Options and Usage Quota meters without querying Claude',
      caps.shellLaunchIntent?.runtimeId === null && caps.shellNoOptions && caps.shellQuotaHidden,
      JSON.stringify({
        shellLaunchIntent: caps.shellLaunchIntent,
        shellNoOptions: caps.shellNoOptions,
        shellQuotaHidden: caps.shellQuotaHidden,
      }),
    );
    ok(
      'Usage Quota meters hide on non-quota runtimes, render live/credits on quota runtimes, and show {agent}-reasoned dashes when unavailable',
      caps.ocQuotaHidden && caps.agyQuotaLive && caps.kimiUnavailable,
      JSON.stringify({
        ocQuotaHidden: caps.ocQuotaHidden,
        agyQuotaLive: caps.agyQuotaLive,
        kimiUnavailable: caps.kimiUnavailable,
      }),
    );
    ok(
      'credit readout hides while switching, drops late out-of-order replies, and formats numbers/currencies/unlimited/stale',
      caps.creditFormattedNumber &&
        caps.hiddenWhileSwitching &&
        caps.droidStaleZero &&
        caps.droppedLateReply &&
        caps.creditUnlimited &&
        caps.creditHiddenOnFail,
      JSON.stringify({
        creditFormattedNumber: caps.creditFormattedNumber,
        hiddenWhileSwitching: caps.hiddenWhileSwitching,
        droidStaleZero: caps.droidStaleZero,
        droppedLateReply: caps.droppedLateReply,
        creditUnlimited: caps.creditUnlimited,
        creditHiddenOnFail: caps.creditHiddenOnFail,
      }),
    );
    ok(
      'Project Overview quota meters follow the active Project selected runtime',
      caps.overviewFollowsAgy && caps.overviewHidesForShellProject,
      JSON.stringify({
        overviewFollowsAgy: caps.overviewFollowsAgy,
        overviewHidesForShellProject: caps.overviewHidesForShellProject,
      }),
    );
    ok(
      'xterm forced-selection follows capabilities.nativeSelection',
      caps.nativeMouse && caps.forcedMouse,
      JSON.stringify({ nativeMouse: caps.nativeMouse, forcedMouse: caps.forcedMouse }),
    );
    ok(
      'session title sync delegates to RuntimeBridge.reconcileSessions() across Antigravity, opencode, and Kimi',
      caps.usedReconcileBridge &&
        caps.rememberedWhileUntitled &&
        caps.opencodeTitled &&
        caps.kimiTitled &&
        caps.freshTitle === 'Generated Antigravity title' &&
        caps.persisted &&
        caps.recovered &&
        caps.ambiguousUntitled,
      JSON.stringify({
        usedReconcileBridge: caps.usedReconcileBridge,
        rememberedWhileUntitled: caps.rememberedWhileUntitled,
        opencodeTitled: caps.opencodeTitled,
        kimiTitled: caps.kimiTitled,
        freshTitle: caps.freshTitle,
        persisted: caps.persisted,
        recovered: caps.recovered,
        ambiguousUntitled: caps.ambiguousUntitled,
      }),
    );
    ok(
      'changing project runtime via agent menu preserves already-materialized session runtime/options/quota/scrollback while applying to unmaterialized and new sessions',
      caps.runningRuntimePreserved && caps.unmatUpdatedToOpencode && caps.newSessionUsesOpencode,
      JSON.stringify({
        runningRuntimePreserved: caps.runningRuntimePreserved,
        unmatUpdatedToOpencode: caps.unmatUpdatedToOpencode,
        newSessionUsesOpencode: caps.newSessionUsesOpencode,
      }),
    );
    ok(
      'update terminal uses structured internalTask intent instead of raw shell string',
      caps.updateIntent?.internalTask === 'update-install' && caps.updateIntent?.runtimeId === null,
      JSON.stringify(caps.updateIntent),
    );
    ok('allocation failure blocks unreserved start', caps.blockedUnreservedStart);

    console.log('== Settings Default Agent Runtime ==');
    const settingsRes = await runSettingsDefaultRuntimeScenario();
    ok(
      'Settings General displays and persists Default Agent Runtime via RuntimeBridge and reacts to onChanged',
      settingsRes.options.map((o) => o.value).join(',') === ',claude,codex' &&
        settingsRes.defaultCalls.join(',') === 'codex' &&
        settingsRes.valueAfterLiveChange === 'claude',
      JSON.stringify(settingsRes),
    );
    console.log('== terminal addons ==');
    checkAddonScenario(await runAddonScenario(), await runAddonScenario('claude'));

    console.log('== renderer failed-session rollback ==');
    const early = await runScenario('after-terminal');
    ok(
      'failure after panel and Terminal removes the tab',
      early.beforeClose.tabs === 0,
      JSON.stringify(early),
    );
    ok(
      'failure after panel and Terminal removes the panel',
      early.beforeClose.terminalPanels === 0,
      JSON.stringify(early),
    );
    ok(
      'failure after panel and Terminal disposes Terminal',
      early.terminalDisposes === 1,
      JSON.stringify(early),
    );
    ok(
      'failure before backend start does not kill a backend',
      early.backendKills === 0,
      JSON.stringify(early),
    );
    ok(
      'failed start releases its reservation exactly once',
      early.releases === 1,
      JSON.stringify(early),
    );
    ok(
      'failed start restores project and tray membership',
      early.beforeClose.projectCount === '' && early.beforeClose.trayTabs === 0,
      JSON.stringify(early),
    );
    ok(
      'failed start preserves the prior overview layout',
      early.beforeClose.overviewShown,
      JSON.stringify(early),
    );
    ok(
      'renderer answers the main-owned root leave request through the file guard',
      early.rootLeaveSubscriptions === 1 &&
        early.rootLeaveChecks === 1 &&
        early.rootLeaveDecision === false,
      JSON.stringify(early),
    );
    ok(
      'renderer dirty guard protects every unload without a generic permit',
      early.beforeClose.rootUnloadPrevented && early.beforeClose.nextUnloadPrevented,
      JSON.stringify(early),
    );

    const late = await runScenario('after-listener');
    ok(
      'failure after backend setup removes tab and panel',
      late.beforeClose.tabs === 0 && late.beforeClose.terminalPanels === 0,
      JSON.stringify(late),
    );
    ok(
      'failure after backend setup disposes terminal resources',
      late.terminalDisposes === 1 &&
        late.selectionDisposes === 0 &&
        late.observerDisconnects === 1 &&
        late.dataListenerCleanups === 1,
      JSON.stringify(late),
    );
    ok(
      'failure after backend setup kills only the started backend',
      late.backendStarts === 1 && late.backendKills === 1,
      JSON.stringify(late),
    );
    ok(
      'later close cannot release the rolled-back reservation again',
      late.releases === 1,
      JSON.stringify(late),
    );
    ok(
      'late failed start restores project, tray, and overview layout',
      late.beforeClose.projectCount === '' &&
        late.beforeClose.trayTabs === 0 &&
        late.beforeClose.overviewShown,
      JSON.stringify(late),
    );

    const declined = await runGeneratedDeclineScenario();
    ok(
      'main-generated failed session remains attached to the retryable tab',
      declined.sessionBeforeClose === declined.generated,
      JSON.stringify(declined),
    );
    ok(
      'closing a declined generated session releases that exact reservation once',
      declined.releases === 1 &&
        declined.releasedSessions[0] === declined.generated &&
        declined.tabsAfterClose === 0,
      JSON.stringify(declined),
    );

    const workspace = await runWorkspaceOverviewScenario();
    ok(
      'restored nested repository sessions appear in the parent Overview without another rail project',
      workspace.projects.length === 1 &&
        workspace.projects[0] === '/srv/dev/trading' &&
        workspace.parentSessions.length === 3 &&
        workspace.parentSessions.filter(
          (tab) =>
            tab.cwd === '/srv/dev/trading/tradingagents' && tab.projectCwd === '/srv/dev/trading',
        ).length === 2 &&
        workspace.parentSessions.some(
          (tab) =>
            tab.cwd === '/srv/dev/trading/reports/daily' && tab.projectCwd === '/srv/dev/trading',
        ) &&
        workspace.nestedSessions === 0 &&
        workspace.workspace?.branch === 'codex-subscription' &&
        workspace.workspace?.sessions === '2' &&
        workspace.sessionRows === 0 &&
        workspace.startButtons === 0,
      JSON.stringify(workspace),
    );
    ok(
      'Overview shows an ordinary nested folder only because it has a restorable session',
      workspace.folder?.kind === 'overview.kind.folder' && workspace.folder?.sessions === '1',
      JSON.stringify(workspace),
    );
    ok(
      'Overview lists inactive worktrees before opening a workspace',
      workspace.worktree?.branch === 'fix/risk' && workspace.worktree?.sessions === '0',
      JSON.stringify(workspace),
    );
    ok(
      'clicking a workspace shows its active and earlier sessions plus every CLI',
      workspace.selected?.name === 'tradingagents' &&
        workspace.selected?.activeSessions === 2 &&
        workspace.selected?.earlierSessions === 1 &&
        workspace.selected?.agents.join(',') === 'codex,shell' &&
        workspace.selected?.historyRequests.join(',') === '/srv/dev/trading/tradingagents',
      JSON.stringify(workspace),
    );
    ok(
      'workspace Back returns to the workspace-only list',
      workspace.back?.workspaces === 4 && workspace.back?.sessionRows === 0,
      JSON.stringify(workspace),
    );
    ok(
      'a chosen CLI starts in the exact workspace',
      workspace.allocation?.[0] === '/srv/dev/trading/tradingagents' &&
        workspace.allocation?.[1] === 'codex',
      JSON.stringify(workspace),
    );

    const projectRecency = await runProjectRecencyScenario();
    ok(
      'the project time follows the latest session while each session keeps its wait time',
      projectRecency.latestWaiting === '5m' &&
        projectRecency.sessionWaits.join(',') === '2h00m,5m' &&
        projectRecency.projectTitle === 'rail.activity' &&
        projectRecency.sessionTitle === 'tab.waiting',
      JSON.stringify(projectRecency),
    );
    ok(
      'restored pane activity supplies project recency without marking sessions busy',
      projectRecency.restored === '5m' && projectRecency.baselineQuiet,
      JSON.stringify(projectRecency),
    );
    ok(
      'new pane output updates the project time from its activity stamp',
      projectRecency.latestOutput === '2m',
      JSON.stringify(projectRecency),
    );
    ok(
      'idle completion preserves the actual activity timestamp',
      projectRecency.latestQuiet === '2m',
      JSON.stringify(projectRecency),
    );
    ok(
      'screen-based question detection preserves the actual activity timestamp',
      projectRecency.screenAsking,
      JSON.stringify(projectRecency),
    );
    ok(
      'selecting a session updates project recency and the clock keeps counting',
      projectRecency.selected === '0m' && projectRecency.selectedLater === '2m',
      JSON.stringify(projectRecency),
    );
    ok(
      'focusing an already visible terminal updates project recency',
      projectRecency.focused === '0m',
      JSON.stringify(projectRecency),
    );
    ok(
      'using the already focused terminal updates recency without navigation',
      projectRecency.refocused,
      JSON.stringify(projectRecency),
    );
    ok(
      'prompt animation leaves the project activity time unchanged',
      projectRecency.animationQuiet,
      JSON.stringify(projectRecency),
    );

    const projectStatus = await runProjectStatusScenario();
    ok(
      'current work outranks an older finished session on the project row',
      projectStatus.during.includes('busy') && projectStatus.during.includes('working'),
      JSON.stringify(projectStatus),
    );
    ok(
      'the project row stops working when the current work goes quiet',
      projectStatus.after.includes('done') && !projectStatus.after.includes('working'),
      JSON.stringify(projectStatus),
    );
    ok(
      'the project row follows a watched session from working to quiet',
      projectStatus.watchedDuring.includes('busy') &&
        projectStatus.watchedDuring.includes('working') &&
        projectStatus.watchedAfterOpen.includes('busy') &&
        projectStatus.watchedAfterOpen.includes('working') &&
        projectStatus.watchedAfter.includes('open') &&
        !projectStatus.watchedAfter.includes('working'),
      JSON.stringify(projectStatus),
    );
    ok(
      'a watched question animation does not look like work',
      projectStatus.watchedQuestion.includes('open') &&
        !projectStatus.watchedQuestion.includes('working'),
      JSON.stringify(projectStatus),
    );
    ok(
      'answering a watched question restores live work immediately',
      projectStatus.watchedAnswered.includes('busy') &&
        projectStatus.watchedAnswered.includes('working'),
      JSON.stringify(projectStatus),
    );
    ok(
      'a second watched question is not lost between polls',
      projectStatus.watchedSecondQuestion.includes('open') &&
        !projectStatus.watchedSecondQuestion.includes('working'),
      JSON.stringify(projectStatus),
    );
    ok(
      'pinning a session clears its finished notice',
      projectStatus.pinnedState.includes('open') && !projectStatus.pinnedDoneAt,
      JSON.stringify(projectStatus),
    );
    ok(
      'a hidden pin clears its notice when it becomes visible again',
      !projectStatus.reenteredDoneAt,
      JSON.stringify(projectStatus),
    );
    ok(
      'closing a working session cancels its idle transition',
      !projectStatus.closedDoneAt,
      JSON.stringify(projectStatus),
    );

    const activity = await runIdleActivityScenario();
    ok(
      'idle tmux client redraws preserve the existing wait badge',
      activity.baselineQuiet && activity.redrawQuiet,
      JSON.stringify(activity),
    );
    ok(
      'new pane output makes an opened session busy, then done',
      activity.newOutputBusy && activity.finished,
      JSON.stringify(activity),
    );
    ok(
      'terminal title traffic and unchanged polls preserve completion time',
      activity.finishPreserved,
      JSON.stringify(activity),
    );
    ok(
      'watched tmux output reports work without an attention flag',
      activity.watchedBusy && activity.watchedQuiet,
      JSON.stringify(activity),
    );
    ok(
      'leaving a watched session does not replay old activity',
      activity.switchQuiet,
      JSON.stringify(activity),
    );
    ok(
      'restored sessions still use their own baseline and detect new output',
      activity.restoredBaselineQuiet && activity.restoredBusy,
      JSON.stringify(activity),
    );
    ok(
      'terminals without tmux still report direct output',
      activity.plainOutputBusy && activity.unconfirmedOutputBusy,
      JSON.stringify(activity),
    );

    const fileLinksWin = await createRenderer('terminal-file-links');
    await waitFor(fileLinksWin, "projects.has('/fixture')", 'fixture project loaded');
    const fileLinks = await fileLinksWin.webContents.executeJavaScript(`(async () => {
      const state = window.__sessionTest;
      const id = buildTab({ name: 'Shell', cwd: '/fixture', projectCwd: '/fixture', runtimeId: null });
      const tab = tabs.get(id);
      materialize(tab);
      const term = tab.term;
      const lh = term.options.linkHandler;
      const allowNonHttp = lh.allowNonHttpProtocols === true;
      const hoverEvent = { clientX: 40, clientY: 40 };
      lh.hover(hoverEvent, 'file:///fixture/main.js#L42');
      await new Promise((r) => setTimeout(r, 20));
      const popover = tab.panelEl.querySelector('.term-link-popover');
      const popoverVisible = Boolean(popover && !popover.classList.contains('hidden'));
      const pathText = popover && popover.querySelector('.term-link-path')?.textContent;
      const locText = popover && popover.querySelector('.term-link-loc')?.textContent;
      const pastesBefore = state.pastes.length;
      if (popover) {
        popover.dispatchEvent(new MouseEvent('mousedown', { button: 2, bubbles: true, cancelable: true }));
      }
      await new Promise((r) => setTimeout(r, 10));
      const rightClickOnPopoverDidNotPaste = state.pastes.length === pastesBefore;
      popover.querySelector('.term-link-copy').click();
      const copiedPath = state.clipboardWrites.at(-1);
      lh.activate({}, 'file:///fixture/main.js#L42');
      await new Promise((r) => setTimeout(r, 20));

      // Codex-style vscode://file/ OSC 8 hotlink
      lh.hover(hoverEvent, 'vscode://file/fixture/main.js:18:3');
      await new Promise((r) => setTimeout(r, 20));
      const vscodePathText = popover && popover.querySelector('.term-link-path')?.textContent;
      const vscodeLocText = popover && popover.querySelector('.term-link-loc')?.textContent;
      popover.querySelector('.term-link-copy').click();
      const vscodeCopiedPath = state.clipboardWrites.at(-1);
      lh.activate({}, 'vscode://file/fixture/main.js:18:3');
      await new Promise((r) => setTimeout(r, 20));

      // Unsafe non-HTTP schemes remain blocked even with allowNonHttpProtocols: true
      const urlsBeforeUnsafe = state.openedUrls.length;
      const filesBeforeUnsafe = state.openedFiles.length;
      lh.activate({}, 'javascript:alert(1)');
      await new Promise((r) => setTimeout(r, 10));
      const unsafeBlocked = state.openedUrls.length === urlsBeforeUnsafe
        && state.openedFiles.length === filesBeforeUnsafe;

      // Underlined titled link resolved via transcript fallback in ILinkProvider
      const labelRow = '  • Läs överlämningen';
      term.buffer = {
        active: {
          getLine(idx) {
            if (idx !== 0) return undefined;
            return {
              isWrapped: false,
              length: labelRow.length,
              getCell(col) {
                const ch = labelRow[col];
                if (ch === undefined) return undefined;
                return {
                  getChars: () => ch,
                  getWidth: () => 1,
                  isUnderline: () => (col >= 4 ? 1 : 0),
                };
              },
            };
          },
        },
      };
      const provided = await new Promise((resolve) => {
        state.linkProviders[0].provideLinks(1, resolve);
      });
      const labelLink = provided && provided[0];
      if (labelLink) {
        labelLink.hover(hoverEvent);
        popover.querySelector('.term-link-copy').click();
        labelLink.activate();
      }
      await new Promise((r) => setTimeout(r, 20));
      const labelCopiedPath = state.clipboardWrites.at(-1);

      return {
        allowNonHttp,
        providerRegistered: state.linkProviders.length === 1,
        popoverVisible,
        pathText,
        locText,
        rightClickOnPopoverDidNotPaste,
        copiedPath,
        vscodePathText,
        vscodeLocText,
        vscodeCopiedPath,
        unsafeBlocked,
        labelLinkText: labelLink && labelLink.text,
        labelCopiedPath,
        openedFiles: state.openedFiles,
        fileViewTargets: state.fileViewTargets,
      };
    })()`);
    ok(
      'terminal enables non-HTTP OSC 8 links, registers file link provider, and hover popover copies clean path',
      fileLinks.allowNonHttp &&
        fileLinks.providerRegistered &&
        fileLinks.popoverVisible &&
        fileLinks.pathText === '/fixture/main.js' &&
        fileLinks.locText === ':42' &&
        fileLinks.rightClickOnPopoverDidNotPaste &&
        fileLinks.copiedPath === '/fixture/main.js',
      JSON.stringify(fileLinks),
    );
    ok(
      'clicking OSC 8 file://, Codex vscode://file/, and transcript-resolved underlined links routes to Project Files',
      fileLinks.vscodePathText === '/fixture/main.js' &&
        fileLinks.vscodeLocText === ':18:3' &&
        fileLinks.vscodeCopiedPath === '/fixture/main.js' &&
        fileLinks.unsafeBlocked &&
        fileLinks.labelLinkText === 'Läs överlämningen' &&
        fileLinks.labelCopiedPath === '/fixture/main.js' &&
        fileLinks.openedFiles.length === 3 &&
        fileLinks.openedFiles[0].line === 42 &&
        fileLinks.openedFiles[1].line === 18 &&
        fileLinks.openedFiles[1].column === 3 &&
        fileLinks.openedFiles[2].line === 9 &&
        fileLinks.fileViewTargets.length === 3 &&
        fileLinks.fileViewTargets[0].path === 'main.js' &&
        fileLinks.fileViewTargets[0].line === 42 &&
        fileLinks.fileViewTargets[1].line === 18 &&
        fileLinks.fileViewTargets[1].column === 3 &&
        fileLinks.fileViewTargets[2].line === 9,
      JSON.stringify(fileLinks),
    );

    const textViewerWin = await createRenderer('text-file-viewer');
    await waitFor(textViewerWin, "projects.has('/fixture')", 'fixture project loaded');
    const textViewer = await textViewerWin.webContents.executeJavaScript(`(async () => {
      const state = window.__sessionTest;
      const id = buildTab({ name: 'Shell', cwd: '/fixture', projectCwd: '/fixture', runtimeId: null });
      const tab = tabs.get(id);
      materialize(tab);
      const overlay = document.getElementById('history');
      const body = document.getElementById('history-body');
      // The fixture loads no stylesheet; without a height there is nothing to scroll.
      body.style.cssText = 'height: 200px; overflow: auto; margin: 0;';
      const settle = () => new Promise((r) => setTimeout(r, 20));
      const visible = () => !overlay.classList.contains('hidden');
      const open = async (uri) => {
        tab.term.options.linkHandler.activate({}, uri);
        await settle();
      };
      const press = (key) => document.activeElement.dispatchEvent(
        new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }),
      );
      const inView = () => {
        const line = window.getSelection().getRangeAt(0).getBoundingClientRect();
        const box = body.getBoundingClientRect();
        return line.top >= box.top && line.bottom <= box.bottom;
      };

      // Stands in for the terminal's own input, focused when a link is clicked.
      const terminalInput = document.createElement('textarea');
      document.body.appendChild(terminalInput);
      const terminalKeys = [];
      terminalInput.addEventListener('keydown', (e) => terminalKeys.push(e.key));
      terminalInput.focus();

      await open('file:///tmp/notes.txt');
      const opened = {
        visible: visible(),
        title: document.getElementById('history-title').textContent,
        firstRow: body.textContent.split('\\n')[0],
        atTop: body.scrollTop === 0,
        focused: document.activeElement === body,
      };
      document.getElementById('history-copy').click();
      const copied = state.clipboardWrites.at(-1) === body.textContent;
      press('Escape');
      const closed = {
        hidden: !visible(),
        emptied: body.textContent === '',
        terminalKeys: terminalKeys.slice(),
        focusReturned: document.activeElement === terminalInput,
      };

      const reveal = async (hash) => {
        await open('file:///tmp/notes.txt' + hash);
        const result = { selected: window.getSelection().toString(), inView: inView(), scrolled: body.scrollTop > 0 };
        press('Escape');
        return result;
      };
      return {
        opened,
        copied,
        closed,
        line: await reveal('#L200'),
        range: await reveal('#L200-L202'),
        blank: await reveal('#L300'),
        pastEnd: await reveal('#L9999'),
        filesOpened: state.fileViewTargets.length,
      };
    })()`);
    ok(
      'a terminal link to a text file outside the project opens it in the overlay, from the top',
      textViewer.opened.visible &&
        textViewer.opened.title === '/tmp/notes.txt' &&
        textViewer.opened.firstRow === 'row 1' &&
        textViewer.opened.atTop &&
        textViewer.copied &&
        textViewer.filesOpened === 0,
      JSON.stringify(textViewer),
    );
    ok(
      'the overlay takes the keyboard from the terminal and gives it back when Esc closes it',
      textViewer.opened.focused &&
        textViewer.closed.hidden &&
        textViewer.closed.emptied &&
        textViewer.closed.terminalKeys.length === 0 &&
        textViewer.closed.focusReturned,
      JSON.stringify(textViewer),
    );
    ok(
      'linked lines are selected and scrolled into view, blank and out-of-range ones included',
      textViewer.line.selected === 'row 200' &&
        textViewer.range.selected === 'row 200\nrow 201\nrow 202' &&
        textViewer.pastEnd.selected === 'row 400' &&
        [textViewer.line, textViewer.range, textViewer.blank, textViewer.pastEnd].every(
          (r) => r.inView && r.scrolled,
        ),
      JSON.stringify(textViewer),
    );

    const instructionsWin = await createRenderer('instructions-close-guard', {
      instructionsList: [
        {
          id: 'codex',
          label: 'Codex',
          projectFile: { name: 'AGENTS.md' },
          globalFile: { path: '/home/user/.codex/AGENTS.md' },
        },
      ],
      instructionsRead: {
        ok: true,
        exists: true,
        path: '/fixture/AGENTS.md',
        content: '# Notes\r\nLine 2\r\n',
      },
    });
    await waitFor(instructionsWin, "projects.has('/fixture')", 'fixture project loaded');
    const instrGuardResult = await instructionsWin.webContents.executeJavaScript(`(async () => {
      const waitUntil = async (fn, timeoutMs = 3000) => {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          if (fn()) return true;
          await new Promise((r) => setTimeout(r, 15));
        }
        return false;
      };
      const instrEl = document.getElementById('instr');
      const instrBody = document.getElementById('instr-body');
      const instrBtn = document.getElementById('instr-btn');
      const instrClose = document.getElementById('instr-close');
      const extensionsBtn = document.getElementById('extensions-btn');

      const confirms = [];
      let confirmAnswer = false;
      window.confirm = (msg) => {
        confirms.push(String(msg || ''));
        return confirmAnswer;
      };
      const extOpens = [];
      window.TabDeskExtensions = {
        open(opts) {
          extOpens.push(opts);
        },
        close() {
          return true;
        },
        canClose() {
          return true;
        },
      };

      instrBtn.click();
      await waitUntil(
        () => !instrEl.classList.contains('hidden') && instrBody.value.includes('Line 2'),
      );

      instrClose.click();
      const confirmsAfterCleanClose = confirms.length;
      const hiddenAfterCleanClose = instrEl.classList.contains('hidden');

      extensionsBtn.click();
      const confirmsAfterExtensionsClick = confirms.length;
      const extOpensAfterClean = extOpens.length;

      instrBtn.click();
      await waitUntil(
        () => !instrEl.classList.contains('hidden') && instrBody.value.includes('Line 2'),
      );
      instrBody.value += 'dirty';
      confirmAnswer = false;
      const confirmsBeforeDirtyCancel = confirms.length;
      extensionsBtn.click();
      const confirmsAfterDirtyCancel = confirms.length - confirmsBeforeDirtyCancel;
      const stillOpenAfterDirtyCancel = !instrEl.classList.contains('hidden');
      const extOpensAfterDirtyCancel = extOpens.length;

      confirmAnswer = true;
      extensionsBtn.click();
      const hiddenAfterDirtyConfirm = instrEl.classList.contains('hidden');
      const extOpensAfterDirtyConfirm = extOpens.length;

      confirmAnswer = false;
      const confirmsBeforeSecondClick = confirms.length;
      extensionsBtn.click();
      const confirmsAfterSecondExtensionsClick = confirms.length - confirmsBeforeSecondClick;
      const extOpensAfterSecondClick = extOpens.length;

      return {
        confirmsAfterCleanClose,
        hiddenAfterCleanClose,
        confirmsAfterExtensionsClick,
        extOpensAfterClean,
        confirmsAfterDirtyCancel,
        stillOpenAfterDirtyCancel,
        extOpensAfterDirtyCancel,
        hiddenAfterDirtyConfirm,
        extOpensAfterDirtyConfirm,
        confirmsAfterSecondExtensionsClick,
        extOpensAfterSecondClick,
      };
    })()`);
    ok(
      'closing an unedited CRLF instruction file does not trigger the dirty confirmation',
      instrGuardResult.confirmsAfterCleanClose === 0 && instrGuardResult.hiddenAfterCleanClose,
      JSON.stringify(instrGuardResult),
    );
    ok(
      'opening Skills & Plugins after closing Instructions does not trigger a stale dirty confirmation',
      instrGuardResult.confirmsAfterExtensionsClick === 0 &&
        instrGuardResult.extOpensAfterClean === 1,
      JSON.stringify(instrGuardResult),
    );
    ok(
      'real unsaved instruction edits still prompt on Skills & Plugins and Cancel keeps Instructions open',
      instrGuardResult.confirmsAfterDirtyCancel === 1 &&
        instrGuardResult.stillOpenAfterDirtyCancel &&
        instrGuardResult.extOpensAfterDirtyCancel === 1,
      JSON.stringify(instrGuardResult),
    );
    ok(
      'accepting discard closes Instructions and clears dirty state so subsequent Skills & Plugins clicks do not re-prompt',
      instrGuardResult.hiddenAfterDirtyConfirm &&
        instrGuardResult.extOpensAfterDirtyConfirm === 2 &&
        instrGuardResult.confirmsAfterSecondExtensionsClick === 0 &&
        instrGuardResult.extOpensAfterSecondClick === 3,
      JSON.stringify(instrGuardResult),
    );
  } catch (error) {
    failures += 1;
    console.error(error && error.stack ? error.stack : error);
  } finally {
    for (const window of windows) {
      if (!window.isDestroyed()) window.destroy();
    }
    try {
      fs.rmSync(PROFILE, { recursive: true, force: true });
    } catch (_) {
      /* gone */
    }
    app.exit(failures ? 1 : 0);
  }
});
