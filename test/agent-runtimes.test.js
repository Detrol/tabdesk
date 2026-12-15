const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createAgentRuntimes } = require('../runtimes');

const tempDirs = [];

function makeTempDir(prefix = 'tabdesk-rt-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeExecutable(dir, name) {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  fs.writeFileSync(file, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  fs.chmodSync(file, 0o755);
  return file;
}

function createMemorySettings(initial = {}) {
  const store = { ...initial };
  return {
    store,
    get(key) {
      return store[key];
    },
    set(key, value) {
      store[key] = value;
      return true;
    },
    all() {
      return { ...store };
    },
  };
}

function createHarness(opts = {}) {
  const root = makeTempDir();
  const homeDir = path.join(root, 'home');
  const userDataDir = path.join(root, 'userData');
  const projectsDir = path.join(root, 'projects');
  const binDir = path.join(root, 'bin');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(userDataDir, { recursive: true });
  fs.mkdirSync(projectsDir, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });

  for (const bin of opts.bins || []) {
    makeExecutable(binDir, bin);
  }

  let nowMs = opts.startTime ?? 1_700_000_000_000;
  const clock = {
    now: () => nowMs,
    advance(ms) {
      nowMs += ms;
    },
  };

  const watchers = new Map();
  const watchFile = (file, watchOpts, listener) => {
    const key = path.resolve(file);
    if (!watchers.has(key)) watchers.set(key, new Set());
    watchers.get(key).add(listener);
    return () => {
      const set = watchers.get(key);
      if (!set) return;
      set.delete(listener);
      if (set.size === 0) watchers.delete(key);
    };
  };
  const triggerWatch = (file) => {
    const set = watchers.get(path.resolve(file));
    if (!set) return;
    for (const listener of [...set]) listener();
  };

  const settings = createMemorySettings(opts.settings || {});
  const env = {
    PATH: opts.path !== undefined ? opts.path : binDir,
    ...(opts.env || {}),
  };

  const isValidProject =
    opts.isValidProject ||
    ((projectPath) => {
      if (typeof projectPath !== 'string' || !projectPath) return false;
      const resolved = path.resolve(projectPath);
      return resolved === projectsDir || path.dirname(resolved) === projectsDir;
    });

  const runtimes = createAgentRuntimes({
    homeDir,
    userDataDir,
    env,
    settings,
    isValidProject,
    ports: {
      clock,
      watchFile,
      ...(opts.ports || {}),
    },
  });

  return {
    root,
    homeDir,
    userDataDir,
    projectsDir,
    binDir,
    settings,
    clock,
    watchers,
    triggerWatch,
    runtimes,
    bridge: runtimes.rendererBridge(),
  };
}

afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop();
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch (_) {
      /* already removed */
    }
  }
});

describe('AgentRuntimes — catalog, discovery, bootstrapPath, and selection priority', () => {
  it('discovers all nine Agent Runtimes in catalog order and never includes shell', () => {
    const h = createHarness({
      bins: [
        'claude',
        'codex',
        'agy',
        'opencode',
        'kimi',
        'grok',
        'droid',
        'aider',
        'cursor-agent',
      ],
    });

    const snap = h.bridge.bootSnapshot();
    const roundTripped = JSON.parse(JSON.stringify(snap));
    assert.deepEqual(roundTripped, snap);

    assert.deepEqual(
      snap.installed.map((r) => r.id),
      ['claude', 'codex', 'antigravity', 'opencode', 'kimi', 'grok', 'droid', 'aider', 'cursor'],
    );
    assert.equal(
      snap.installed.some((r) => r.id === 'shell' || r.id === 'gemini'),
      false,
    );

    const aider = snap.installed.find((r) => r.id === 'aider');
    const cursor = snap.installed.find((r) => r.id === 'cursor');
    assert.equal(aider.capabilities.resume, false);
    assert.equal(aider.capabilities.continue, false);
    assert.equal(aider.capabilities.sessionStore, false);
    assert.equal(aider.capabilities.quota, false);
    assert.equal(aider.capabilities.localUsage, false);
    assert.equal(aider.capabilities.memory, false);
    assert.equal(aider.capabilities.skills, false);
    assert.equal(aider.capabilities.plugins, false);
    assert.equal(aider.capabilities.nativeSelection, false);
    assert.equal(aider.capabilities.instructions, true);
    assert.equal(aider.capabilities.globalInstructions, false);
    assert.equal(cursor.capabilities.globalInstructions, true);
    assert.equal(cursor.capabilities.quota, false);
    assert.equal(cursor.capabilities.sessionStore, false);

    h.runtimes.dispose();
  });

  it('bootstrapPath prepends existing runtime binary directories and enables discovery', () => {
    const h = createHarness({ bins: [], path: '' });
    makeExecutable(path.join(h.homeDir, '.opencode', 'bin'), 'opencode');
    makeExecutable(path.join(h.homeDir, '.local', 'bin'), 'claude');
    makeExecutable(path.join(h.homeDir, '.kimi-code', 'bin'), 'kimi');

    assert.deepEqual(h.bridge.bootSnapshot().installed, []);

    const nextPath = h.runtimes.bootstrapPath();
    assert.ok(nextPath.includes(path.join(h.homeDir, '.opencode', 'bin')));
    assert.ok(nextPath.includes(path.join(h.homeDir, '.local', 'bin')));
    assert.ok(nextPath.includes(path.join(h.homeDir, '.kimi-code', 'bin')));
    assert.equal(nextPath.includes(path.join(h.homeDir, '.grok', 'bin')), false);

    assert.deepEqual(
      h.bridge.bootSnapshot().installed.map((r) => r.id),
      ['claude', 'opencode', 'kimi'],
    );
    // Calling bootstrapPath a second time does not duplicate directories
    assert.equal(h.runtimes.bootstrapPath(), nextPath);
    h.runtimes.dispose();
  });

  it('tabdesk.sh desktop launcher aligns PATH directories and order with AgentRuntimes.bootstrapPath()', () => {
    const basePath = '/usr/bin:/bin';
    const h = createHarness({ bins: [], path: basePath });
    const runtimeDirs = [
      '.codex/bin',
      '.opencode/bin',
      '.kimi-code/bin',
      '.grok/bin',
      '.local/bin',
      '.npm-global/bin',
      'bin',
    ];
    for (const rel of runtimeDirs) {
      fs.mkdirSync(path.join(h.homeDir, rel), { recursive: true });
    }

    const expectedPath = h.runtimes.bootstrapPath();

    // Stage an isolated launcher directory with a stub electron binary that prints PATH.
    const launcherDir = makeTempDir('tabdesk-sh-');
    const launcherCopy = path.join(launcherDir, 'tabdesk.sh');
    fs.copyFileSync(path.join(__dirname, '..', 'tabdesk.sh'), launcherCopy);
    fs.chmodSync(launcherCopy, 0o755);
    const stubDir = path.join(launcherDir, 'node_modules', '.bin');
    fs.mkdirSync(stubDir, { recursive: true });
    const stubElectron = path.join(stubDir, 'electron');
    fs.writeFileSync(stubElectron, '#!/bin/sh\nprintf "%s" "$PATH"\n', { mode: 0o755 });
    fs.chmodSync(stubElectron, 0o755);

    const actualPath = execFileSync('/bin/sh', [launcherCopy], {
      env: { HOME: h.homeDir, PATH: basePath },
      encoding: 'utf8',
    });

    assert.equal(actualPath, expectedPath);

    // Re-running with an already bootstrapped PATH does not duplicate any directory.
    const secondPass = execFileSync('/bin/sh', [launcherCopy], {
      env: { HOME: h.homeDir, PATH: actualPath },
      encoding: 'utf8',
    });
    assert.equal(secondPass, expectedPath);
    h.runtimes.dispose();
  });

  it('resolves runtime selection in strict priority order with legacy gemini and shell migration', async () => {
    const projA = '/tmp/proj-a';
    const projB = '/tmp/proj-b';
    const projC = '/tmp/proj-c';
    const projD = '/tmp/proj-d';

    const h = createHarness({
      bins: ['codex', 'agy', 'grok'],
      settings: {
        defaultRuntime: 'grok',
        projectAgents: {
          [projA]: 'gemini',
          [projB]: 'shell',
          [projC]: 'claude', // uninstalled
        },
      },
    });

    // projA: retired 'gemini' transparently maps to installed 'antigravity'
    assert.equal((await h.bridge.getState(projA)).runtimeId, 'antigravity');
    // projB: legacy 'shell' explicitly selects plain shell (null)
    const shellState = await h.bridge.getState(projB);
    assert.equal(shellState.runtimeId, null);
    assert.deepEqual(shellState.options, []);
    assert.equal(shellState.capabilities.quota, false);
    // projC: stored 'claude' is uninstalled -> falls back to configured defaultRuntime ('grok')
    assert.equal((await h.bridge.getState(projC)).runtimeId, 'grok');
    // projD: no stored selection -> uses configured defaultRuntime ('grok')
    assert.equal((await h.bridge.getState(projD)).runtimeId, 'grok');
    // Non-destructive: legacy projectAgents untouched
    assert.equal(h.settings.store.projectAgents[projA], 'gemini');

    // Changing defaultRuntime to an uninstalled runtime falls back to first installed in catalog ('codex')
    assert.equal(h.bridge.setDefaultRuntime('claude').ok, true);
    assert.equal((await h.bridge.getState(projD)).runtimeId, 'codex');

    // Rejects retired 'gemini' and fake 'shell' on write
    assert.equal(h.bridge.setDefaultRuntime('gemini').ok, false);
    assert.equal(h.bridge.setDefaultRuntime('shell').ok, false);
    assert.equal(h.bridge.selectRuntime({ projectPath: projD, runtimeId: 'gemini' }).ok, false);
    assert.equal(h.bridge.selectRuntime({ projectPath: projD, runtimeId: 'shell' }).ok, false);

    // Explicit null selects plain shell
    assert.equal(h.bridge.selectRuntime({ projectPath: projD, runtimeId: null }).ok, true);
    assert.equal((await h.bridge.getState(projD)).runtimeId, null);

    h.runtimes.dispose();
  });

  it('falls back to plain shell (null) when zero Agent Runtimes are installed', async () => {
    const h = createHarness({ bins: [], path: '' });
    const state = await h.bridge.getState('/tmp/any');
    assert.equal(state.runtimeId, null);
    assert.equal(h.bridge.bootSnapshot().fallbackRuntime, null);
    h.runtimes.dispose();
  });
});

describe('AgentRuntimes — unified Launch Options, discovery, and legacy migration', () => {
  it('discovers Antigravity models via agy models, reads default from settings.json, and exposes none..max effort ladder', async () => {
    let calls = 0;
    const h = createHarness({
      bins: ['agy'],
      env: {},
      ports: {
        execCli(bin, args) {
          if (bin === 'agy' && args[0] === 'models') {
            calls += 1;
            return {
              ok: true,
              stdout: [
                'Fetching available models...',
                'gemini-4-neon-high\tGemini 4 Neon (High)',
                'claude-opus-5.5\tClaude Opus 5.5',
                'bad;whoami\tInjected Model',
              ].join('\n'),
            };
          }
          return { ok: false, stdout: '' };
        },
      },
    });

    const agyDir = path.join(h.homeDir, '.gemini', 'antigravity-cli');
    fs.mkdirSync(agyDir, { recursive: true });
    fs.writeFileSync(
      path.join(agyDir, 'settings.json'),
      JSON.stringify({ model: 'Orchestrator (Neon)' }),
    );

    const state1 = await h.bridge.getState('/tmp/proj');
    assert.equal(state1.runtimeId, 'antigravity');
    assert.deepEqual(
      state1.options.map((o) => o.id),
      ['model', 'effort'],
    );

    const modelOpt = state1.options.find((o) => o.id === 'model');
    assert.equal(modelOpt.resolvedDefault, 'Orchestrator (Neon)');
    assert.deepEqual(
      modelOpt.choices.map((c) => c.id),
      ['default', 'gemini-4-neon-high', 'claude-opus-5.5'],
    );
    assert.equal(modelOpt.choices[1].label, 'Gemini 4 Neon (High)');

    const effortOpt = state1.options.find((o) => o.id === 'effort');
    assert.deepEqual(
      effortOpt.choices.map((c) => c.id),
      ['default', 'none', 'low', 'medium', 'high', 'xhigh', 'max'],
    );

    // Cached within 5m TTL
    await h.bridge.getState('/tmp/proj');
    assert.equal(calls, 1);

    // Refreshes after TTL expires
    h.clock.advance(5 * 60 * 1000 + 1);
    await h.bridge.getState('/tmp/proj');
    assert.equal(calls, 2);

    h.runtimes.dispose();
  });

  it('honors AGY_HOME, OPENCODE_CONFIG, and kimi provider list --json with displayName labels', async () => {
    const tmp = makeTempDir('tabdesk-env-extra-');
    const agyHome = path.join(tmp, 'custom-agy');
    const ocConfigFile = path.join(tmp, 'custom-oc.json');
    fs.mkdirSync(agyHome, { recursive: true });
    fs.writeFileSync(
      path.join(agyHome, 'settings.json'),
      JSON.stringify({ model: 'gemini-4-neon-high', effort: 'high' }),
    );
    fs.writeFileSync(ocConfigFile, JSON.stringify({ model: 'openai/gpt-5' }));

    const h = createHarness({
      bins: ['agy', 'opencode', 'kimi'],
      env: { AGY_HOME: agyHome, OPENCODE_CONFIG: ocConfigFile },
      ports: {
        execCli(bin, args) {
          if (bin === 'kimi' && args[0] === 'provider' && args[1] === 'list') {
            return {
              ok: true,
              stdout: JSON.stringify({
                models: {
                  'kimi-k3': { displayName: 'Kimi K3' },
                  'bad;id': { displayName: 'Bad' },
                },
              }),
            };
          }
          return { ok: false, stdout: '' };
        },
      },
    });

    assert.equal(h.runtimes.homeDirOf('antigravity'), agyHome);
    const agy = await h.bridge.getState({ projectPath: '/p', runtimeId: 'antigravity' });
    assert.equal(agy.options.find((o) => o.id === 'model').resolvedDefault, 'gemini-4-neon-high');
    assert.equal(agy.options.find((o) => o.id === 'effort').resolvedDefault, 'high');

    const oc = await h.bridge.getState({ projectPath: '/p', runtimeId: 'opencode' });
    assert.equal(oc.options[0].resolvedDefault, 'openai/gpt-5');

    const kimi = await h.bridge.getState({ projectPath: '/p', runtimeId: 'kimi' });
    const kimiChoices = kimi.options.find((o) => o.id === 'model').choices;
    assert.deepEqual(
      kimiChoices.map((c) => [c.id, c.label]),
      [
        ['default', 'Default'],
        ['kimi-k3', 'Kimi K3'],
      ],
    );

    h.runtimes.dispose();
  });

  it('honors env home overrides and reads defaults and choices for claude, codex, opencode, kimi, grok, and droid', async () => {
    const tmp = makeTempDir('tabdesk-homes-');
    const claudeCfg = path.join(tmp, 'custom-claude');
    const codexHome = path.join(tmp, 'custom-codex');
    const xdgConfig = path.join(tmp, 'xdg-config');
    const kimiHome = path.join(tmp, 'custom-kimi');
    const grokHome = path.join(tmp, 'custom-grok');
    fs.mkdirSync(claudeCfg, { recursive: true });
    fs.mkdirSync(path.join(codexHome, 'sessions', '2026', '12', '14'), { recursive: true });
    fs.mkdirSync(path.join(xdgConfig, 'opencode'), { recursive: true });
    fs.mkdirSync(kimiHome, { recursive: true });
    fs.mkdirSync(grokHome, { recursive: true });

    fs.writeFileSync(
      path.join(claudeCfg, 'settings.json'),
      JSON.stringify({ model: 'opus', effortLevel: 'xhigh' }),
    );
    fs.writeFileSync(
      path.join(codexHome, 'config.toml'),
      'model = "gpt-5.6-sol"\nmodel_reasoning_effort = "ultra"\n[profiles.fast]\nmodel = "ignored"\n',
    );
    fs.writeFileSync(
      path.join(codexHome, 'sessions', '2026', '12', '14', 'rollout-1.jsonl'),
      '{"model":"gpt-5.6-terra"}\n{"model":"bad;rm"}\n',
    );
    fs.writeFileSync(
      path.join(xdgConfig, 'opencode', 'opencode.json'),
      JSON.stringify({ model: 'anthropic/claude-sonnet-4' }),
    );
    fs.writeFileSync(
      path.join(kimiHome, 'config.toml'),
      'default_model = "kimi-k2.5"\n[thinking]\neffort = "high"\n[models."kimi-k2.5"]\n[models."kimi-k3"]\n',
    );
    fs.writeFileSync(
      path.join(grokHome, 'config.toml'),
      '[models]\ndefault = "grok-4.6"\ndefault_reasoning_effort = "xhigh"\n',
    );

    const h = createHarness({
      bins: ['claude', 'codex', 'opencode', 'kimi', 'grok', 'droid'],
      env: {
        CLAUDE_CONFIG_DIR: claudeCfg,
        CODEX_HOME: codexHome,
        XDG_CONFIG_HOME: xdgConfig,
        KIMI_CODE_HOME: kimiHome,
        GROK_HOME: grokHome,
      },
      ports: {
        execCli(bin, args) {
          if (bin === 'opencode' && args[0] === 'models') {
            return { ok: true, stdout: 'anthropic/claude-sonnet-4\nopenai/gpt-5\nbad;rm\n' };
          }
          if (bin === 'grok' && args[0] === 'models') {
            return {
              ok: true,
              stdout: 'Available models:\n  * grok-4.6 (default)\n  - grok-4.5\n  - bad;rm\n',
            };
          }
          // Kimi CLI fails -> falls back to config.toml [models."..."]
          return { ok: false, stdout: '' };
        },
      },
    });

    // Factory settings with autonomyLevel "off" -> falls back to "medium"
    const factoryDir = path.join(h.homeDir, '.factory');
    fs.mkdirSync(factoryDir, { recursive: true });
    fs.writeFileSync(
      path.join(factoryDir, 'settings.json'),
      JSON.stringify({ sessionDefaultSettings: { autonomyLevel: 'off' } }),
    );

    const claude = await h.bridge.getState({ projectPath: '/p', runtimeId: 'claude' });
    assert.equal(claude.options.find((o) => o.id === 'model').resolvedDefault, 'opus');
    assert.equal(claude.options.find((o) => o.id === 'effort').resolvedDefault, 'xhigh');
    assert.equal(
      claude.options.find((o) => o.id === 'effort').choices.find((c) => c.id === 'ultracode').hint,
      'bar.effort.hint.ultracode',
    );

    const codex = await h.bridge.getState({ projectPath: '/p', runtimeId: 'codex' });
    assert.equal(codex.options.find((o) => o.id === 'model').resolvedDefault, 'gpt-5.6-sol');
    assert.deepEqual(
      codex.options.find((o) => o.id === 'model').choices.map((c) => c.id),
      ['default', 'gpt-5.6-sol', 'gpt-5.6-terra'],
    );
    assert.equal(codex.options.find((o) => o.id === 'effort').resolvedDefault, 'ultra');

    const opencode = await h.bridge.getState({ projectPath: '/p', runtimeId: 'opencode' });
    assert.deepEqual(
      opencode.options.map((o) => o.id),
      ['model'],
    );
    assert.equal(opencode.options[0].resolvedDefault, 'anthropic/claude-sonnet-4');
    assert.deepEqual(
      opencode.options[0].choices.map((c) => c.id),
      ['default', 'anthropic/claude-sonnet-4', 'openai/gpt-5'],
    );

    const kimi = await h.bridge.getState({ projectPath: '/p', runtimeId: 'kimi' });
    assert.equal(kimi.options.find((o) => o.id === 'model').resolvedDefault, 'kimi-k2.5');
    assert.deepEqual(
      kimi.options.find((o) => o.id === 'model').choices.map((c) => c.id),
      ['default', 'kimi-k2.5', 'kimi-k3'],
    );
    assert.equal(kimi.options.find((o) => o.id === 'effort').resolvedDefault, 'high');

    const grok = await h.bridge.getState({ projectPath: '/p', runtimeId: 'grok' });
    assert.equal(grok.options.find((o) => o.id === 'model').resolvedDefault, 'grok-4.6');
    assert.deepEqual(
      grok.options.find((o) => o.id === 'model').choices.map((c) => c.id),
      ['default', 'grok-4.6', 'grok-4.5'],
    );
    assert.equal(grok.options.find((o) => o.id === 'effort').resolvedDefault, 'xhigh');

    const droid = await h.bridge.getState({ projectPath: '/p', runtimeId: 'droid' });
    assert.deepEqual(
      droid.options.map((o) => o.id),
      ['autonomy'],
    );
    assert.equal(droid.options[0].onDefault, 'inject');
    assert.equal(droid.options[0].resolvedDefault, 'medium');

    // Updating Factory autonomyLevel to 'high' reflects in resolvedDefault
    fs.writeFileSync(
      path.join(factoryDir, 'settings.json'),
      JSON.stringify({ sessionDefaultSettings: { autonomyLevel: 'high' } }),
    );
    const droid2 = await h.bridge.getState({ projectPath: '/p', runtimeId: 'droid' });
    assert.equal(droid2.options[0].resolvedDefault, 'high');

    h.runtimes.dispose();
  });

  it('migrates legacy projectModels, projectEfforts, and projectAutonomies non-destructively and clears on default', async () => {
    const proj = '/tmp/legacy-proj';
    const h = createHarness({
      bins: ['claude', 'codex', 'antigravity', 'agy', 'droid'],
      settings: {
        projectModels: {
          [proj]: 'opus[1m]',
          [`codex|${proj}`]: 'gpt-5.6-sol',
          [`gemini|${proj}`]: 'obsolete-gemini-model',
        },
        projectEfforts: {
          [`claude|${proj}`]: 'max',
        },
        projectAutonomies: {
          [`droid|${proj}`]: 'high',
        },
      },
    });

    const claude = await h.bridge.getState({ projectPath: proj, runtimeId: 'claude' });
    assert.equal(claude.options.find((o) => o.id === 'model').value, 'opus[1m]');
    assert.equal(claude.options.find((o) => o.id === 'effort').value, 'max');

    const codex = await h.bridge.getState({ projectPath: proj, runtimeId: 'codex' });
    assert.equal(codex.options.find((o) => o.id === 'model').value, 'gpt-5.6-sol');

    // Legacy gemini model picks do NOT carry over to antigravity
    const agy = await h.bridge.getState({ projectPath: proj, runtimeId: 'antigravity' });
    assert.equal(agy.options.find((o) => o.id === 'model').value, 'default');

    const droid = await h.bridge.getState({ projectPath: proj, runtimeId: 'droid' });
    assert.equal(droid.options.find((o) => o.id === 'autonomy').value, 'high');

    // Setting 'default' clears the stored override even when inherited from legacy settings
    const cleared = h.bridge.setLaunchOption({
      projectPath: proj,
      runtimeId: 'claude',
      optionId: 'model',
      value: 'default',
    });
    assert.equal(cleared.ok, true);
    assert.equal(cleared.value, 'default');

    const claudeAfter = await h.bridge.getState({ projectPath: proj, runtimeId: 'claude' });
    assert.equal(claudeAfter.options.find((o) => o.id === 'model').value, 'default');
    // Other migrated entries remain intact!
    assert.equal(claudeAfter.options.find((o) => o.id === 'effort').value, 'max');
    assert.equal(
      (await h.bridge.getState({ projectPath: proj, runtimeId: 'droid' })).options[0].value,
      'high',
    );
    // Legacy keys themselves were not destroyed
    assert.equal(h.settings.store.projectModels[proj], 'opus[1m]');
    assert.equal(h.settings.store.projectAutonomies[`droid|${proj}`], 'high');

    // Rejects invalid option values and unsupported options
    assert.equal(
      h.bridge.setLaunchOption({
        projectPath: proj,
        runtimeId: 'claude',
        optionId: 'model',
        value: 'bad;rm',
      }).ok,
      false,
    );
    assert.equal(
      h.bridge.setLaunchOption({
        projectPath: proj,
        runtimeId: 'claude',
        optionId: 'autonomy',
        value: 'high',
      }).ok,
      false,
    );
    assert.equal(
      h.bridge.setLaunchOption({
        projectPath: proj,
        runtimeId: 'droid',
        optionId: 'autonomy',
        value: 'turbo',
      }).ok,
      false,
    );

    h.runtimes.dispose();
  });
});

describe('AgentRuntimes — resolveLaunch synthesis, env delivery, resume omission, and allowlists', () => {
  it('returns a plain login shell launch plan with zero Launch Options when runtimeId is null', () => {
    const h = createHarness({ bins: ['claude'] });
    const plan = h.runtimes.resolveLaunch({
      cwd: '/tmp/p',
      projectPath: '/tmp/p',
      runtimeId: null,
    });
    assert.equal(plan.ok, true);
    assert.equal(plan.runtimeId, null);
    assert.equal(plan.isShell, true);
    assert.equal(plan.command, null);
    assert.deepEqual(plan.argv, []);
    assert.deepEqual(plan.appliedOptions, {});
    assert.equal(plan.sessionPrefix, 'shell');
    assert.equal(plan.env.PATH, h.binDir);
    h.runtimes.dispose();
  });

  it('assembles fresh launch argv, quoted command, and bootstrapped PATH + env Launch Options', () => {
    const h = createHarness({ bins: [], path: '' });
    const kimiBin = path.join(h.homeDir, '.kimi-code', 'bin');
    const localBin = path.join(h.homeDir, '.local', 'bin');
    makeExecutable(kimiBin, 'kimi');
    makeExecutable(localBin, 'claude');
    makeExecutable(localBin, 'agy');
    makeExecutable(localBin, 'codex');
    makeExecutable(localBin, 'grok');
    makeExecutable(localBin, 'droid');
    h.runtimes.bootstrapPath();

    const proj = '/tmp/launch-proj';
    h.bridge.setLaunchOption({
      projectPath: proj,
      runtimeId: 'claude',
      optionId: 'model',
      value: 'opus[1m]',
    });
    h.bridge.setLaunchOption({
      projectPath: proj,
      runtimeId: 'claude',
      optionId: 'effort',
      value: 'ultracode',
    });
    const claudePlan = h.runtimes.resolveLaunch({
      cwd: proj,
      projectPath: proj,
      runtimeId: 'claude',
    });
    assert.equal(claudePlan.ok, true);
    assert.deepEqual(claudePlan.argv, [
      'claude',
      '--dangerously-skip-permissions',
      '--model',
      'opus[1m]',
      '--effort',
      'ultracode',
    ]);
    assert.equal(
      claudePlan.command,
      "claude --dangerously-skip-permissions --model 'opus[1m]' --effort ultracode",
    );
    assert.ok(claudePlan.env.PATH.includes(localBin));

    // Kimi delivers effort via env var, not CLI flag
    h.bridge.setLaunchOption({
      projectPath: proj,
      runtimeId: 'kimi',
      optionId: 'model',
      value: 'kimi-k3',
    });
    h.bridge.setLaunchOption({
      projectPath: proj,
      runtimeId: 'kimi',
      optionId: 'effort',
      value: 'max',
    });
    const kimiPlan = h.runtimes.resolveLaunch({ cwd: proj, projectPath: proj, runtimeId: 'kimi' });
    assert.equal(kimiPlan.ok, true);
    assert.deepEqual(kimiPlan.argv, ['kimi', '--auto', '--model', 'kimi-k3']);
    assert.equal(kimiPlan.env.KIMI_MODEL_THINKING_EFFORT, 'max');
    assert.ok(kimiPlan.env.PATH.includes(kimiBin));

    // Antigravity supports full effort ladder including xhigh & max
    h.bridge.setLaunchOption({
      projectPath: proj,
      runtimeId: 'antigravity',
      optionId: 'model',
      value: 'gemini-4-neon-high',
    });
    h.bridge.setLaunchOption({
      projectPath: proj,
      runtimeId: 'antigravity',
      optionId: 'effort',
      value: 'xhigh',
    });
    const agyPlan = h.runtimes.resolveLaunch({
      cwd: proj,
      projectPath: proj,
      runtimeId: 'antigravity',
    });
    assert.deepEqual(agyPlan.argv, [
      'agy',
      '--dangerously-skip-permissions',
      '--model',
      'gemini-4-neon-high',
      '--effort',
      'xhigh',
    ]);

    // Codex effort uses -c model_reasoning_effort=...
    h.bridge.setLaunchOption({
      projectPath: proj,
      runtimeId: 'codex',
      optionId: 'effort',
      value: 'ultra',
    });
    const codexPlan = h.runtimes.resolveLaunch({
      cwd: proj,
      projectPath: proj,
      runtimeId: 'codex',
    });
    assert.deepEqual(codexPlan.argv, [
      'codex',
      '--dangerously-bypass-approvals-and-sandbox',
      '-c',
      'model_reasoning_effort=ultra',
    ]);

    // Grok effort uses --reasoning-effort
    h.bridge.setLaunchOption({
      projectPath: proj,
      runtimeId: 'grok',
      optionId: 'effort',
      value: 'none',
    });
    const grokPlan = h.runtimes.resolveLaunch({ cwd: proj, projectPath: proj, runtimeId: 'grok' });
    assert.deepEqual(grokPlan.argv, [
      'grok',
      '--permission-mode',
      'auto',
      '--reasoning-effort',
      'none',
    ]);

    // Droid always injects --auto even on 'default' (resolving Factory settings with 'medium' fallback)
    const droidDefault = h.runtimes.resolveLaunch({
      cwd: proj,
      projectPath: proj,
      runtimeId: 'droid',
    });
    assert.deepEqual(droidDefault.argv, ['droid', '--auto', 'medium']);
    assert.equal(droidDefault.appliedOptions.autonomy, 'medium');
    assert.equal(droidDefault.selectedOptions.autonomy, 'default');

    fs.mkdirSync(path.join(h.homeDir, '.factory'), { recursive: true });
    fs.writeFileSync(
      path.join(h.homeDir, '.factory', 'settings.json'),
      JSON.stringify({ sessionDefaultSettings: { autonomyLevel: 'low' } }),
    );
    const droidFactory = h.runtimes.resolveLaunch({
      cwd: proj,
      projectPath: proj,
      runtimeId: 'droid',
    });
    assert.deepEqual(droidFactory.argv, ['droid', '--auto', 'low']);

    h.bridge.setLaunchOption({
      projectPath: proj,
      runtimeId: 'droid',
      optionId: 'autonomy',
      value: 'high',
    });
    const droidExplicit = h.runtimes.resolveLaunch({
      cwd: proj,
      projectPath: proj,
      runtimeId: 'droid',
    });
    assert.deepEqual(droidExplicit.argv, ['droid', '--auto', 'high']);

    h.runtimes.dispose();
  });

  it('omits all Launch Options (including Droid --auto and Kimi env) when resuming or continuing', () => {
    const h = createHarness({ bins: ['claude', 'codex', 'agy', 'kimi', 'droid', 'aider'] });
    const proj = '/tmp/resume-proj';
    h.bridge.setLaunchOption({
      projectPath: proj,
      runtimeId: 'claude',
      optionId: 'model',
      value: 'opus',
    });
    h.bridge.setLaunchOption({
      projectPath: proj,
      runtimeId: 'claude',
      optionId: 'effort',
      value: 'max',
    });
    h.bridge.setLaunchOption({
      projectPath: proj,
      runtimeId: 'kimi',
      optionId: 'effort',
      value: 'max',
    });
    h.bridge.setLaunchOption({
      projectPath: proj,
      runtimeId: 'droid',
      optionId: 'autonomy',
      value: 'high',
    });

    const claudeResume = h.runtimes.resolveLaunch({
      cwd: proj,
      projectPath: proj,
      runtimeId: 'claude',
      resume: { id: 'sess_123-abc' },
    });
    assert.equal(claudeResume.ok, true);
    assert.deepEqual(claudeResume.argv, [
      'claude',
      '--dangerously-skip-permissions',
      '--resume',
      'sess_123-abc',
    ]);
    assert.deepEqual(claudeResume.appliedOptions, {});

    const codexContinue = h.runtimes.resolveLaunch({
      cwd: proj,
      projectPath: proj,
      runtimeId: 'codex',
      resume: { latest: true },
    });
    assert.deepEqual(codexContinue.argv, [
      'codex',
      '--dangerously-bypass-approvals-and-sandbox',
      'resume',
      '--last',
    ]);

    const agyResume = h.runtimes.resolveLaunch({
      cwd: proj,
      projectPath: proj,
      runtimeId: 'antigravity',
      resume: { id: 'conv-42' },
    });
    assert.deepEqual(agyResume.argv, [
      'agy',
      '--dangerously-skip-permissions',
      '--conversation',
      'conv-42',
    ]);

    const kimiResume = h.runtimes.resolveLaunch({
      cwd: proj,
      projectPath: proj,
      runtimeId: 'kimi',
      resume: { id: 'k-9' },
    });
    assert.deepEqual(kimiResume.argv, ['kimi', '--auto', '--session', 'k-9']);
    assert.equal(kimiResume.env.KIMI_MODEL_THINKING_EFFORT, undefined);

    const droidResume = h.runtimes.resolveLaunch({
      cwd: proj,
      projectPath: proj,
      runtimeId: 'droid',
      resume: { id: 'd-7' },
    });
    assert.deepEqual(droidResume.argv, ['droid', '-r', 'd-7']);

    const droidContinue = h.runtimes.resolveLaunch({
      cwd: proj,
      projectPath: proj,
      runtimeId: 'droid',
      resume: { latest: true },
    });
    assert.deepEqual(droidContinue.argv, ['droid', '-r']);

    // Runtimes without resume support reject resume requests cleanly
    const aiderResume = h.runtimes.resolveLaunch({
      cwd: proj,
      projectPath: proj,
      runtimeId: 'aider',
      resume: { id: 'abc' },
    });
    assert.equal(aiderResume.ok, false);

    h.runtimes.dispose();
  });

  it('rejects unsafe resume identifiers, invalid option overrides, and unknown runtime IDs', () => {
    const h = createHarness({ bins: ['claude', 'agy'] });
    const proj = '/tmp/sec-proj';

    assert.equal(h.runtimes.resolveLaunch({ cwd: proj, runtimeId: 'gemini' }).ok, false);
    assert.equal(h.runtimes.resolveLaunch({ cwd: proj, runtimeId: 'shell' }).ok, false);
    assert.equal(
      h.runtimes.resolveLaunch({ cwd: proj, runtimeId: 'claude', resume: { id: '-evil' } }).ok,
      false,
    );
    assert.equal(
      h.runtimes.resolveLaunch({ cwd: proj, runtimeId: 'claude', resume: { id: 'a;whoami' } }).ok,
      false,
    );
    assert.equal(
      h.runtimes.resolveLaunch({
        cwd: proj,
        runtimeId: 'antigravity',
        options: { model: 'bad;whoami' },
      }).ok,
      false,
    );
    assert.equal(
      h.runtimes.resolveLaunch({
        cwd: proj,
        runtimeId: 'antigravity',
        options: { effort: 'ultra' },
      }).ok,
      false,
    );
    assert.equal(
      h.runtimes.resolveLaunch({
        cwd: proj,
        runtimeId: 'claude',
        session: 'td-claude-ok_1',
      }).session,
      'td-claude-ok_1',
    );
    assert.equal(
      h.runtimes.resolveLaunch({
        cwd: proj,
        runtimeId: 'claude',
        session: 'td-claude-bad;whoami',
      }).ok,
      false,
    );
    assert.equal(
      h.runtimes.resolveLaunch({
        cwd: proj,
        runtimeId: null,
        session: 'not-a-td-session',
      }).ok,
      false,
    );

    h.runtimes.dispose();
  });
});

describe('AgentRuntimes — active configuration watching', () => {
  it('watches all installed runtimes config files, preserves watchers across Claude -> Codex -> Claude switches, reconciles catalog changes, and cleans up on dispose', async () => {
    const h = createHarness({ bins: ['claude', 'codex'] });
    const projA = '/tmp/watch-proj-a';
    const projB = '/tmp/watch-proj-b';
    const claudeSettings = path.join(h.homeDir, '.claude', 'settings.json');
    const codexConfig = path.join(h.homeDir, '.codex', 'config.toml');
    const agySettings = path.join(h.homeDir, '.gemini', 'antigravity-cli', 'settings.json');
    fs.mkdirSync(path.dirname(claudeSettings), { recursive: true });
    fs.mkdirSync(path.dirname(codexConfig), { recursive: true });
    fs.mkdirSync(path.dirname(agySettings), { recursive: true });
    fs.writeFileSync(claudeSettings, JSON.stringify({ model: 'sonnet' }));
    fs.writeFileSync(codexConfig, 'model = "gpt-5.6-sol"\n');
    fs.writeFileSync(agySettings, JSON.stringify({ model: 'Orchestrator (Neon)' }));

    const events = [];
    const unsub = h.bridge.onChanged((ev) => events.push(ev));

    // Querying Claude watches all installed runtimes' config files (Claude + Codex, not uninstalled Antigravity)
    await h.bridge.getState({ projectPath: projA, runtimeId: 'claude' });
    assert.equal(h.watchers.has(path.resolve(claudeSettings)), true);
    assert.equal(h.watchers.has(path.resolve(codexConfig)), true);
    assert.equal(h.watchers.has(path.resolve(agySettings)), false);

    // Touching file without changing default emits nothing
    h.triggerWatch(claudeSettings);
    h.triggerWatch(codexConfig);
    assert.equal(events.filter((e) => e.kind === 'config').length, 0);

    // Switching Claude -> Codex -> Claude (cached switch back without re-querying Claude)
    // must keep Claude's watcher alive and emit config changes for BOTH runtimes.
    await h.bridge.getState({ projectPath: projB, runtimeId: 'codex' });
    assert.equal(h.watchers.has(path.resolve(claudeSettings)), true);
    assert.equal(h.watchers.has(path.resolve(codexConfig)), true);

    // Edit Claude's config while Codex was the most recent getState call (cached switch back to Claude / split pane)
    fs.writeFileSync(claudeSettings, JSON.stringify({ model: 'opus' }));
    h.triggerWatch(claudeSettings);
    const cfgAfterClaude = events.filter((e) => e.kind === 'config');
    assert.equal(cfgAfterClaude.length, 1);
    assert.equal(cfgAfterClaude[0].runtimeId, 'claude');
    assert.equal(cfgAfterClaude[0].defaults.model, 'opus');

    // Edit Codex's config as well
    fs.writeFileSync(codexConfig, 'model = "gpt-5.6-terra"\n');
    h.triggerWatch(codexConfig);
    const cfgAfterCodex = events.filter((e) => e.kind === 'config');
    assert.equal(cfgAfterCodex.length, 2);
    assert.equal(cfgAfterCodex[1].runtimeId, 'codex');
    assert.equal(cfgAfterCodex[1].defaults.model, 'gpt-5.6-terra');

    // Switching a project to plain shell does not tear down watchers for installed runtimes
    h.bridge.selectRuntime({ projectPath: projA, runtimeId: null });
    assert.equal(h.watchers.has(path.resolve(claudeSettings)), true);
    assert.equal(h.watchers.has(path.resolve(codexConfig)), true);

    // Installing Antigravity and uninstalling Codex reconciles watched files once discovery refreshes
    makeExecutable(h.binDir, 'agy');
    fs.unlinkSync(path.join(h.binDir, 'codex'));
    h.clock.advance(6000);
    h.bridge.bootSnapshot();
    assert.equal(h.watchers.has(path.resolve(claudeSettings)), true);
    assert.equal(h.watchers.has(path.resolve(codexConfig)), false);
    assert.equal(h.watchers.has(path.resolve(agySettings)), true);

    fs.writeFileSync(agySettings, JSON.stringify({ model: 'Claude Opus 5.5' }));
    h.triggerWatch(agySettings);
    const cfgAfterAgy = events.filter((e) => e.kind === 'config');
    assert.equal(cfgAfterAgy.length, 3);
    assert.equal(cfgAfterAgy[2].runtimeId, 'antigravity');
    assert.equal(cfgAfterAgy[2].defaults.model, 'Claude Opus 5.5');

    // Disposing cleans up all watchers
    unsub();
    h.runtimes.dispose();
    assert.equal(h.watchers.size, 0);
  });
});

describe('AgentRuntimes — classifyScreen, instructions, protectedSyncPaths, and Wave 2 facet slots', () => {
  it('suppresses unchanged TUI redraws for dedupeRedraws runtimes and classifies waiting-for-input questions', () => {
    const h = createHarness({ bins: ['claude', 'codex', 'agy'] });

    // Antigravity redraw deduplication
    const r1 = h.runtimes.classifyScreen({
      runtimeId: 'antigravity',
      sessionKey: 's-agy',
      pane: '%1',
      stamp: 100,
      screen: 'Prompt > ',
    });
    assert.equal(r1.dedupeRedraws, true);
    assert.equal(r1.redrawSuppressed, false);
    assert.equal(r1.effectiveStamp, 100);

    // Same screen content with newer tmux stamp -> suppressed, keeps stamp 100
    const r2 = h.runtimes.classifyScreen({
      runtimeId: 'antigravity',
      sessionKey: 's-agy',
      pane: '%1',
      stamp: 105,
      screen: 'Prompt > ',
    });
    assert.equal(r2.redrawSuppressed, true);
    assert.equal(r2.effectiveStamp, 100);

    // Unchanged tmux stamp without re-capturing pane still retains effectiveStamp 100
    const r2b = h.runtimes.classifyScreen({
      runtimeId: 'antigravity',
      sessionKey: 's-agy',
      pane: '%1',
      stamp: 105,
    });
    assert.equal(r2b.redrawSuppressed, true);
    assert.equal(r2b.effectiveStamp, 100);

    // Changed screen content advances stamp to 112
    const r3 = h.runtimes.classifyScreen({
      runtimeId: 'antigravity',
      sessionKey: 's-agy',
      pane: '%1',
      stamp: 112,
      screen: 'Working on step 2...',
    });
    assert.equal(r3.redrawSuppressed, false);
    assert.equal(r3.effectiveStamp, 112);

    // Missing screen (capture failure) never suppresses and resets digest so next capture cannot jump backward
    const r4 = h.runtimes.classifyScreen({
      runtimeId: 'antigravity',
      sessionKey: 's-agy',
      pane: '%1',
      stamp: 120,
      screen: null,
    });
    assert.equal(r4.redrawSuppressed, false);
    assert.equal(r4.effectiveStamp, 120);

    const r5 = h.runtimes.classifyScreen({
      runtimeId: 'antigravity',
      sessionKey: 's-agy',
      pane: '%1',
      stamp: 125,
      screen: 'Working on step 2...',
    });
    assert.equal(r5.redrawSuppressed, false);
    assert.equal(r5.effectiveStamp, 125);

    // Non-dedupe runtime never suppresses even with identical screen
    h.runtimes.classifyScreen({
      runtimeId: 'claude',
      sessionKey: 's-cl',
      pane: '%2',
      stamp: 200,
      screen: 'Same',
    });
    const cl2 = h.runtimes.classifyScreen({
      runtimeId: 'claude',
      sessionKey: 's-cl',
      pane: '%2',
      stamp: 210,
      screen: 'Same',
    });
    assert.equal(cl2.dedupeRedraws, false);
    assert.equal(cl2.redrawSuppressed, false);
    assert.equal(cl2.effectiveStamp, 210);

    // Waiting-for-input detection: Codex title pattern
    assert.equal(
      h.runtimes.classifyScreen({
        runtimeId: 'codex',
        title: '[ ! ] Action Required | tabdesk',
      }).asking,
      true,
    );
    assert.equal(
      h.runtimes.classifyScreen({
        runtimeId: 'codex',
        title: '[ . ] Action Required | tabdesk',
      }).asking,
      true,
    );
    assert.equal(
      h.runtimes.classifyScreen({
        runtimeId: 'codex',
        title: '⠼ working',
      }).asking,
      false,
    );
    assert.equal(
      h.runtimes.classifyScreen({
        runtimeId: 'claude',
        title: '✳ Working title',
      }).asking,
      false,
    );

    // Runtime-specific screen patterns
    assert.equal(
      h.runtimes.classifyScreen({
        runtimeId: 'codex',
        screen: 'Allow Codex to run `rm -rf /`?',
      }).asking,
      true,
    );
    assert.equal(
      h.runtimes.classifyScreen({
        runtimeId: 'claude',
        screen: 'Plan complete.\nReady to code?',
      }).asking,
      true,
    );

    // Shared numbered-caret menu, footer hint, approval wording, wrapped bullet question
    const claudeMenu = [
      'What line should I add?',
      '❯ 1. Brief note',
      '  2. Custom note',
      'Enter to select · ↑/↓ to navigate · Esc to cancel',
    ].join('\n');
    assert.equal(
      h.runtimes.classifyScreen({ runtimeId: 'claude', screen: claudeMenu }).asking,
      true,
    );

    assert.equal(
      h.runtimes.classifyScreen({
        runtimeId: null,
        screen: 'Do you want to proceed?\n  Yes\n  No',
      }).asking,
      true,
    );

    assert.equal(
      h.runtimes.classifyScreen({
        runtimeId: 'claude',
        screen: [
          '● I can do this two ways, depending on how you want',
          '  errors handled. Which path do you prefer?',
          '',
          '❯ ',
        ].join('\n'),
      }).asking,
      true,
    );

    // Non-asking screens: plain numbered prose, earlier bullet ?, idle prompt
    assert.equal(
      h.runtimes.classifyScreen({
        runtimeId: 'claude',
        screen: 'Plan:\n1. Read file\n2. Run tests\n3. Ship',
      }).asking,
      false,
    );
    assert.equal(
      h.runtimes.classifyScreen({
        runtimeId: 'claude',
        screen: ['● Should I continue?', '  ⎿ Yes', '● Done.', '', '❯ '].join('\n'),
      }).asking,
      false,
    );

    h.runtimes.dispose();
  });

  it('lists, reads, and writes global and Project instruction files safely without raw paths', () => {
    const tmp = makeTempDir('tabdesk-instr-');
    const grokHome = path.join(tmp, 'grok-home');
    const kimiHome = path.join(tmp, 'kimi-home');
    const h = createHarness({
      bins: ['claude', 'agy', 'grok', 'kimi', 'droid', 'aider', 'cursor-agent'],
      env: { GROK_HOME: grokHome, KIMI_CODE_HOME: kimiHome },
    });

    const proj = path.join(h.projectsDir, 'demo');
    fs.mkdirSync(proj, { recursive: true });

    // Listing for invalid project returns empty
    assert.deepEqual(h.runtimes.instructions.list('/etc'), []);

    const listed = h.runtimes.instructions.list(proj);
    const agyEntry = listed.find((e) => e.id === 'antigravity');
    assert.equal(agyEntry.projectFile.path, path.join(proj, 'AGENTS.md'));
    assert.equal(agyEntry.globalFile.path, path.join(h.homeDir, '.gemini', 'GEMINI.md'));
    const aiderEntry = listed.find((e) => e.id === 'aider');
    assert.equal(aiderEntry.projectFile.path, path.join(proj, 'AGENTS.md'));
    assert.equal(aiderEntry.globalFile, null);
    const cursorEntry = listed.find((e) => e.id === 'cursor');
    assert.equal(cursorEntry.globalFile.path, path.join(h.homeDir, '.cursor', 'AGENTS.md'));

    // Missing file reads cleanly as exists: false
    const missing = h.runtimes.instructions.read('claude', 'project', proj);
    assert.equal(missing.ok, true);
    assert.equal(missing.exists, false);
    assert.equal(missing.content, '');

    // Write & read project file
    assert.equal(h.runtimes.instructions.write('claude', 'project', proj, '# Rules\n').ok, true);
    assert.equal(fs.readFileSync(path.join(proj, 'CLAUDE.md'), 'utf8'), '# Rules\n');
    const reread = h.runtimes.instructions.read('claude', 'project', proj);
    assert.equal(reread.ok, true);
    assert.equal(reread.exists, true);
    assert.equal(reread.content, '# Rules\n');

    // Global write creates parent dir and respects env home overrides
    assert.equal(h.runtimes.instructions.write('grok', 'global', proj, '# Grok global\n').ok, true);
    assert.equal(fs.readFileSync(path.join(grokHome, 'AGENTS.md'), 'utf8'), '# Grok global\n');
    assert.equal(
      h.runtimes.instructions.read('kimi', 'global', proj).path,
      path.join(kimiHome, 'AGENTS.md'),
    );
    assert.equal(
      h.runtimes.instructions.read('droid', 'global', proj).path,
      path.join(h.homeDir, '.factory', 'AGENTS.md'),
    );

    // Security & validation rejections
    assert.equal(h.runtimes.instructions.read('unknown', 'project', proj).ok, false);
    assert.equal(h.runtimes.instructions.read('claude', 'bogus', proj).ok, false);
    assert.equal(h.runtimes.instructions.read('aider', 'global', proj).ok, false);
    assert.equal(h.runtimes.instructions.write('claude', 'project', '/etc', 'x').ok, false);
    assert.equal(
      h.runtimes.instructions.write(
        'claude',
        'project',
        path.join(h.projectsDir, '..', 'escape'),
        'x',
      ).ok,
      false,
    );
    assert.equal(h.runtimes.instructions.write('claude', 'project', proj, null).ok, false);

    h.runtimes.dispose();
  });

  it('derives protectedSyncPaths across all registered runtimes regardless of PATH installation', () => {
    const h = createHarness({ bins: [], path: '' });
    const protectedPaths = h.runtimes.protectedSyncPaths();

    const expected = [
      'CLAUDE.md',
      'AGENTS.md',
      '.claude',
      '.codex',
      '.gemini',
      '.agent',
      '.agents',
      '.opencode',
      '.factory',
      '.kimi-code',
      '.grok',
      '.cursor',
      '.aider.conf.yml',
      '.aiderignore',
    ];
    for (const item of expected) {
      assert.ok(protectedPaths.includes(item), `missing sync-protected path: ${item}`);
    }
    // Deduplicated
    assert.equal(protectedPaths.length, new Set(protectedPaths).size);
    h.runtimes.dispose();
  });

  it('provides clean default and pass-through behavior for Wave 2 facet slots with strict runtimeId isolation', async () => {
    const h = createHarness({ bins: ['claude', 'aider'] });

    // Plain shell and non-quota runtimes report unsupported quota
    assert.deepEqual(await h.bridge.getQuota(null), { ok: false, reason: 'unsupported' });
    assert.deepEqual(await h.bridge.getQuota('aider'), { ok: false, reason: 'unsupported' });

    // Default empty responses when Wave 2 facets are not yet registered
    assert.deepEqual(await h.bridge.listSessions({ cwd: '/tmp/p' }), []);
    assert.equal(
      await h.runtimes.readTranscript({ runtimeId: 'claude', cwd: '/tmp/p', sessionId: 'abc' }),
      null,
    );
    assert.deepEqual(
      await h.runtimes.extractTranscriptLinks({
        runtimeId: 'claude',
        cwd: '/tmp/p',
        sessionId: 'abc',
      }),
      [],
    );
    assert.equal(
      (await h.runtimes.reconcileSessions({ runtimeId: null, cwd: '/tmp/p', sessions: [] })).ok,
      false,
    );
    const stats = await h.bridge.getStats();
    assert.equal(stats.total.tokens, 0);
    assert.deepEqual(stats.byRuntime, {});
    assert.equal(h.runtimes.extensionContext().drivers.length, 7);
    assert.equal(typeof h.runtimes.portable.scan, 'function');
    h.runtimes.dispose();

    // Custom definition plugging in sessions + quota + extensions facets delegates cleanly
    const root = makeTempDir('tabdesk-facet-');
    const binDir = path.join(root, 'bin');
    makeExecutable(binDir, 'mock-cli');
    let quotaCalls = 0;
    let nowMs = 1_000_000;
    let currentAccount = 'acct-1';
    let releaseFirstSlow = null;
    const custom = createAgentRuntimes({
      homeDir: path.join(root, 'home'),
      env: { PATH: binDir },
      ports: { clock: { now: () => nowMs } },
      definitions: [
        {
          id: 'mock',
          label: 'Mock',
          bin: 'mock-cli',
          launch: { baseArgs: [] },
          sessions: {
            list: async () => [{ id: 's1', title: 'Hello', at: 100, born: 90 }],
            readTranscript: async (_ctx, { sessionId }) => `transcript:${sessionId}`,
            extractFileLinks: async () => [{ label: 'a.js', target: '/p/a.js' }],
          },
          quota: {
            fingerprint: async () => currentAccount,
            fetch: async () => {
              quotaCalls += 1;
              if (quotaCalls === 1) return { ok: true, session: { pct: 25 } };
              if (quotaCalls === 2) return { ok: false, reason: 'network' };
              if (quotaCalls === 3) return { ok: false, reason: 'auth' };
              if (quotaCalls === 4) {
                return new Promise((resolve) => {
                  releaseFirstSlow = () => resolve({ ok: true, session: { pct: 99 } });
                });
              }
              return { ok: true, session: { pct: 40 } };
            },
          },
          extensions: {
            skills: { global: () => '/skills' },
            plugins: { requiresTrust: true },
          },
        },
      ],
    });
    const customBridge = custom.rendererBridge();
    const desc = customBridge.bootSnapshot().installed[0];
    assert.equal(desc.capabilities.sessionStore, true);
    assert.equal(desc.capabilities.quota, true);
    assert.equal(desc.capabilities.pluginTrust, true);

    const listed = await customBridge.listSessions({ cwd: '/p' });
    assert.equal(listed.length, 1);
    assert.equal(listed[0].runtimeId, 'mock');

    // Explicit runtimeId dispatch works for 'mock' and never crosses to null/other
    assert.equal(
      await custom.readTranscript({ runtimeId: 'mock', cwd: '/p', sessionId: 's1' }),
      'transcript:s1',
    );
    assert.equal(
      await custom.readTranscript({ runtimeId: null, cwd: '/p', sessionId: 's1' }),
      null,
    );
    assert.equal(
      await custom.readTranscript({ runtimeId: 'mock', cwd: '/p', sessionId: '-bad' }),
      null,
    );
    assert.equal(
      (await custom.extractTranscriptLinks({ runtimeId: 'mock', cwd: '/p', sessionId: 's1' }))
        .length,
      1,
    );

    // Quota cache: 60s TTL + 15m stale fallback on transient error
    const q1 = await customBridge.getQuota('mock');
    assert.deepEqual(q1, { ok: true, session: { pct: 25 } });
    await customBridge.getQuota('mock');
    assert.equal(quotaCalls, 1);

    nowMs += 61 * 1000;
    const q2 = await customBridge.getQuota('mock');
    assert.equal(quotaCalls, 2);
    assert.deepEqual(q2, { ok: true, session: { pct: 25 }, stale: true });

    // Auth failure must never fall back to stale cache
    nowMs += 61 * 1000;
    const q3 = await customBridge.getQuota('mock');
    assert.equal(quotaCalls, 3);
    assert.deepEqual(q3, { ok: false, reason: 'auth' });

    // In-flight request invalidated by account switch (A -> B -> A) returns account-changed
    currentAccount = 'acct-2';
    const slowPending = customBridge.getQuota('mock');
    await Promise.resolve();
    currentAccount = 'acct-3';
    const qAcct3 = await customBridge.getQuota('mock');
    assert.deepEqual(qAcct3, { ok: true, session: { pct: 40 } });
    releaseFirstSlow();
    assert.deepEqual(await slowPending, { ok: false, reason: 'account-changed' });
    // Abandoned slow fetch must not have overwritten acct-3's cached value
    assert.deepEqual(await customBridge.getQuota('mock'), { ok: true, session: { pct: 40 } });

    assert.equal(custom.extensionContext().drivers.length, 1);
    assert.equal(custom.extensionContext().drivers[0].id, 'mock');
    custom.dispose();
  });
});
