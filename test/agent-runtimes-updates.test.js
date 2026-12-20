const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createAgentRuntimes, kit } = require('../runtimes');

const tempDirs = [];
const harnesses = [];

function makeTempDir(prefix = 'tabdesk-upd-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeExecutable(dir, name, content = '#!/bin/sh\nexit 0\n') {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  fs.writeFileSync(file, content, { mode: 0o755 });
  fs.chmodSync(file, 0o755);
  return file;
}

function createHarness({
  bins = [],
  pathValue,
  execCli,
  execUpgrade,
  fetchJson,
  getActiveSessionCounts,
  settings: initialSettings,
  startTime,
} = {}) {
  const root = makeTempDir();
  const homeDir = path.join(root, 'home');
  const userDataDir = path.join(root, 'userData');
  const binDir = path.join(root, 'bin');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(userDataDir, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });

  for (const bin of bins) {
    makeExecutable(binDir, bin);
  }

  let nowMs = startTime ?? Date.parse('2026-12-20T13:00:00.000Z');
  const clock = {
    now: () => nowMs,
    advance(ms) {
      nowMs += ms;
    },
  };

  const calls = { exec: [], upgrade: [], fetch: [], activeCounts: 0 };
  const wrappedExec = async (bin, args = [], opts = {}) => {
    calls.exec.push({ bin, args: [...args], opts });
    if (execCli) return execCli(bin, args, opts);
    return { ok: false, stdout: '', stderr: 'unexpected exec' };
  };
  const wrappedUpgrade = execUpgrade
    ? async (bin, args = [], opts = {}) => {
        calls.upgrade.push({ bin, args: [...args], opts });
        return execUpgrade(bin, args, opts);
      }
    : undefined;
  const wrappedActiveCounts = getActiveSessionCounts
    ? async () => {
        calls.activeCounts += 1;
        return getActiveSessionCounts();
      }
    : undefined;
  const wrappedFetch = async (url, opts = {}) => {
    calls.fetch.push({ url, opts });
    if (fetchJson) return fetchJson(url, opts);
    return { ok: false, status: 500, data: null, error: new Error('unexpected fetch') };
  };

  const settingsStore = { ...(initialSettings || {}) };
  const settings = {
    get: (k) => settingsStore[k],
    set: (k, v) => {
      settingsStore[k] = v;
      return true;
    },
    all: () => ({ ...settingsStore }),
  };

  const runtimes = createAgentRuntimes({
    homeDir,
    userDataDir,
    env: { PATH: pathValue !== undefined ? pathValue : binDir },
    settings,
    ports: {
      clock,
      watchFile: () => () => {},
      execCli: wrappedExec,
      ...(wrappedUpgrade ? { execUpgrade: wrappedUpgrade } : {}),
      ...(wrappedActiveCounts ? { getActiveSessionCounts: wrappedActiveCounts } : {}),
      fetchJson: wrappedFetch,
    },
  });
  harnesses.push(runtimes);

  return {
    root,
    homeDir,
    userDataDir,
    binDir,
    clock,
    calls,
    settings,
    settingsStore,
    runtimes,
    bridge: runtimes.rendererBridge(),
  };
}

afterEach(() => {
  while (harnesses.length) {
    try {
      harnesses.pop().dispose();
    } catch (_) {
      /* already disposed */
    }
  }
  while (tempDirs.length) {
    const dir = tempDirs.pop();
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch (_) {
      /* already removed */
    }
  }
});

describe('kit version normalization, comparison, and binary resolution', () => {
  it('normalizes leading v and banner metadata without throwing', () => {
    assert.equal(kit.normalizeVersion('2.1.42 (Claude Code)'), '2.1.42');
    assert.equal(kit.normalizeVersion('codex-cli 0.114.0'), '0.114.0');
    assert.equal(kit.normalizeVersion('Antigravity CLI v1.2.3-beta.1'), '1.2.3-beta.1');
    assert.equal(kit.normalizeVersion('kimi, version 0.12.0'), '0.12.0');
    assert.equal(kit.normalizeVersion('v1.5.0+build.9'), '1.5.0+build.9');
    assert.equal(kit.normalizeVersion('aider 0.82.2'), '0.82.2');
    assert.equal(kit.normalizeVersion(''), null);
    assert.equal(kit.normalizeVersion('not a version'), null);
    assert.equal(kit.normalizeVersion(null), null);
  });

  it('compares semver numeric segments and prerelease suffixes cleanly', () => {
    assert.equal(kit.isNewer('v1.10.0', '1.9.9'), true);
    assert.equal(kit.isNewer('1.2.3', 'v1.2.3'), false);
    assert.equal(kit.isNewer('1.2.3', '1.2.3-beta.1'), true);
    assert.equal(kit.isNewer('1.2.3-beta.1', '1.2.3'), false);
    assert.equal(kit.isNewer('1.2.3-beta.10', '1.2.3-beta.2'), true);
    assert.equal(kit.isNewer('1.2.3', '1.2.3+build.42'), false);
    assert.equal(kit.isNewer('invalid', '1.0.0'), false);
    assert.equal(kit.isNewer('1.0.0', null), true);
  });

  it('resolves executable path and realpath safely', () => {
    const dir = makeTempDir();
    const realDir = path.join(dir, 'real');
    const linkDir = path.join(dir, 'link');
    fs.mkdirSync(linkDir, { recursive: true });
    const realFile = makeExecutable(realDir, 'my-tool');
    const linkFile = path.join(linkDir, 'my-tool');
    fs.symlinkSync(realFile, linkFile);

    assert.equal(kit.resolveBin('my-tool', linkDir), linkFile);
    assert.equal(kit.resolveBin('missing-tool', linkDir), null);
    assert.equal(kit.realpathSafe(linkFile), fs.realpathSync(realFile));
    assert.equal(kit.realpathSafe('/does/not/exist/bin'), '/does/not/exist/bin');
    assert.equal(kit.realpathSafe(null), null);
  });
});

describe('AgentRuntimes — version discovery and update checks across all 9 runtimes', () => {
  it('exposes updates and updateCheck capabilities declaratively in bootSnapshot', () => {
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
    const byId = Object.fromEntries(h.bridge.bootSnapshot().catalog.map((r) => [r.id, r]));
    for (const id of ['claude', 'codex', 'opencode', 'aider', 'grok', 'droid']) {
      assert.equal(byId[id].capabilities.updates, true, `${id} updates`);
      assert.equal(byId[id].capabilities.updateCheck, true, `${id} updateCheck`);
    }
    for (const id of ['antigravity', 'kimi', 'cursor']) {
      assert.equal(byId[id].capabilities.updates, true, `${id} updates`);
      assert.equal(byId[id].capabilities.updateCheck, false, `${id} updateCheck`);
    }
  });

  it('checks all 9 runtimes using each runtime strategy and computes availableCount without trigger-only runtimes', async () => {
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
      execCli: async (bin, args) => {
        const cmd = [bin, ...args].join(' ');
        if (cmd === 'claude --version') return { ok: true, stdout: '2.1.40 (Claude Code)\n' };
        if (cmd === 'codex --version') return { ok: true, stdout: 'codex-cli 0.114.0\n' };
        if (cmd === 'agy --version') return { ok: true, stdout: 'Antigravity CLI v1.4.0\n' };
        if (cmd === 'opencode --version') return { ok: true, stdout: '1.2.15\n' };
        if (cmd === 'kimi --version') return { ok: true, stdout: 'kimi, version 0.12.0\n' };
        if (cmd === 'grok --version') return { ok: true, stdout: 'grok 0.3.4\n' };
        if (cmd === 'grok update --check --json') {
          return {
            ok: true,
            stdout: JSON.stringify({ current: '0.3.4', latest: '0.4.0', updateAvailable: true }),
          };
        }
        if (cmd === 'droid --version') return { ok: true, stdout: 'droid 0.18.1\n' };
        if (cmd === 'droid update --check') {
          return { ok: true, stdout: 'Already on the latest version (0.18.1)\n' };
        }
        if (cmd === 'aider --version') return { ok: true, stdout: 'aider 0.82.0\n' };
        if (cmd === 'cursor-agent --version') {
          return { ok: true, stdout: 'cursor-agent 2025.05.01-abc123\n' };
        }
        return { ok: false, stdout: '', stderr: `unexpected: ${cmd}` };
      },
      fetchJson: async (url) => {
        if (url === 'https://registry.npmjs.org/@anthropic-ai/claude-code/latest') {
          return { ok: true, status: 200, data: { version: '2.1.45' } };
        }
        if (url === 'https://registry.npmjs.org/@openai/codex/latest') {
          return { ok: true, status: 200, data: { version: '0.114.0' } };
        }
        if (url === 'https://api.github.com/repos/anomalyco/opencode/releases/latest') {
          return { ok: true, status: 200, data: { tag_name: 'v1.3.0' } };
        }
        if (url === 'https://pypi.org/pypi/aider-chat/json') {
          return { ok: true, status: 200, data: { info: { version: '0.82.2' } } };
        }
        return { ok: false, status: 404, data: null, error: new Error(`unexpected url: ${url}`) };
      },
    });

    const events = [];
    const off = h.bridge.onChanged((ev) => events.push(ev));

    const result = await h.bridge.checkUpdates();
    off();

    assert.equal(result.checking, false);
    assert.equal(result.checkedAt, '2026-12-20T13:00:00.000Z');
    // claude (2.1.40->2.1.45), opencode (1.2.15->1.3.0), grok (0.3.4->0.4.0), aider (0.82.0->0.82.2)
    assert.equal(result.availableCount, 4);

    const byId = Object.fromEntries(result.items.map((item) => [item.id, item]));
    assert.deepEqual(
      result.items.map((i) => i.id),
      ['claude', 'codex', 'antigravity', 'opencode', 'kimi', 'grok', 'droid', 'aider', 'cursor'],
    );

    assert.equal(byId.claude.installedVersion, '2.1.40');
    assert.equal(byId.claude.latestVersion, '2.1.45');
    assert.equal(byId.claude.checkable, true);
    assert.equal(byId.claude.available, true);
    assert.equal(byId.claude.status, 'available');

    assert.equal(byId.codex.installedVersion, '0.114.0');
    assert.equal(byId.codex.latestVersion, '0.114.0');
    assert.equal(byId.codex.available, false);
    assert.equal(byId.codex.status, 'current');

    assert.equal(byId.opencode.installedVersion, '1.2.15');
    assert.equal(byId.opencode.latestVersion, '1.3.0');
    assert.equal(byId.opencode.available, true);
    assert.equal(byId.opencode.status, 'available');

    assert.equal(byId.grok.installedVersion, '0.3.4');
    assert.equal(byId.grok.latestVersion, '0.4.0');
    assert.equal(byId.grok.available, true);
    assert.equal(byId.grok.status, 'available');

    assert.equal(byId.droid.installedVersion, '0.18.1');
    assert.equal(byId.droid.latestVersion, '0.18.1');
    assert.equal(byId.droid.available, false);
    assert.equal(byId.droid.status, 'current');

    assert.equal(byId.aider.installedVersion, '0.82.0');
    assert.equal(byId.aider.latestVersion, '0.82.2');
    assert.equal(byId.aider.available, true);
    assert.equal(byId.aider.status, 'available');
    assert.equal(byId.aider.installer, null);

    for (const id of ['antigravity', 'kimi', 'cursor']) {
      assert.equal(byId[id].checkable, false, `${id} checkable`);
      assert.equal(byId[id].available, false, `${id} available`);
      assert.equal(byId[id].status, 'uncheckable', `${id} status`);
      assert.equal(byId[id].latestVersion, null, `${id} latestVersion`);
    }
    assert.equal(byId.antigravity.installedVersion, '1.4.0');
    assert.equal(byId.kimi.installedVersion, '0.12.0');
    assert.equal(byId.cursor.installedVersion, '2025.05.01-abc123');

    // Never query npm for opencode.
    assert.equal(
      h.calls.fetch.some((c) => c.url.includes('npmjs.org') && c.url.includes('opencode')),
      false,
    );
    assert.ok(events.some((e) => e.type === 'updates' && e.updates.checking === true));
    assert.ok(events.some((e) => e.type === 'updates' && e.updates.checking === false));
    assert.deepEqual(h.bridge.getUpdateState(), result);
  });

  it('detects aider installer from resolved executable path and shebang', async () => {
    const cases = [
      {
        name: 'uv tool symlink target',
        target: ['uv', 'tools', 'aider-chat', 'bin', 'aider'],
        script: '#!/usr/bin/env python3\n',
        expected: 'uv-tool',
      },
      {
        name: 'pipx venv symlink target',
        target: ['pipx', 'venvs', 'aider-chat', 'bin', 'aider'],
        script: '#!/usr/bin/env python3\n',
        expected: 'pipx',
      },
      {
        name: 'pip site-packages path',
        target: ['lib', 'python3.12', 'site-packages', 'aider'],
        script: '#!/usr/bin/env python3\n',
        expected: 'pip',
      },
      {
        name: 'pip dist-packages path',
        target: ['lib', 'python3', 'dist-packages', 'aider'],
        script: '#!/usr/bin/env python3\n',
        expected: 'pip',
      },
      {
        name: 'uv tool shebang script',
        target: null,
        script: '#!/home/u/.local/share/uv/tools/aider-chat/bin/python\n',
        expected: 'uv-tool',
      },
      {
        name: 'pipx shebang script',
        target: null,
        script: '#!/home/u/.local/pipx/venvs/aider-chat/bin/python\n',
        expected: 'pipx',
      },
      {
        name: 'generic env python3 shebang',
        target: null,
        script: '#!/usr/bin/env python3\n',
        expected: null,
      },
      {
        name: 'conda env python shebang',
        target: null,
        script: '#!/opt/conda/envs/ai/bin/python3.11\n',
        expected: null,
      },
      {
        name: 'homebrew cellar python shebang',
        target: null,
        script: '#!/opt/homebrew/Cellar/aider/0.82.0/libexec/bin/python3.12\n',
        expected: null,
      },
      {
        name: 'custom venv python shebang',
        target: null,
        script: '#!/home/u/projects/myvenv/bin/python\n',
        expected: null,
      },
      {
        name: 'unrecognized custom wrapper',
        target: null,
        script: '#!/bin/sh\nexit 0\n',
        expected: null,
      },
    ];

    for (const tc of cases) {
      const root = makeTempDir();
      const binDir = path.join(root, 'bin');
      fs.mkdirSync(binDir, { recursive: true });
      if (tc.target) {
        const targetFile = makeExecutable(
          path.join(root, ...tc.target.slice(0, -1)),
          tc.target[tc.target.length - 1],
          tc.script,
        );
        fs.symlinkSync(targetFile, path.join(binDir, 'aider'));
      } else {
        makeExecutable(binDir, 'aider', tc.script);
      }

      const h = createHarness({
        pathValue: binDir,
        execCli: async () => ({ ok: true, stdout: 'aider 0.82.0\n' }),
        fetchJson: async () => ({ ok: true, status: 200, data: { info: { version: '0.82.0' } } }),
      });

      const res = await h.bridge.checkUpdates();
      const aider = res.items.find((item) => item.id === 'aider');
      assert.equal(aider.installer, tc.expected, tc.name);
    }
  });

  it('parses droid update available output and grok up-to-date JSON', async () => {
    const h = createHarness({
      bins: ['grok', 'droid'],
      execCli: async (bin, args) => {
        const cmd = [bin, ...args].join(' ');
        if (cmd === 'grok --version') return { ok: true, stdout: '0.4.0\n' };
        if (cmd === 'grok update --check --json') {
          return {
            ok: true,
            stdout: JSON.stringify({
              currentVersion: '0.4.0',
              latestVersion: '0.4.0',
              updateAvailable: false,
            }),
          };
        }
        if (cmd === 'droid --version') return { ok: true, stdout: '0.18.1\n' };
        if (cmd === 'droid update --check') {
          return { ok: true, stdout: 'Update available: 0.18.1 -> 0.19.0\n' };
        }
        return { ok: false, stdout: '', stderr: 'unexpected' };
      },
    });

    const res = await h.bridge.checkUpdates();
    const byId = Object.fromEntries(res.items.map((item) => [item.id, item]));
    assert.equal(byId.grok.available, false);
    assert.equal(byId.grok.status, 'current');
    assert.equal(byId.grok.latestVersion, '0.4.0');
    assert.equal(byId.droid.available, true);
    assert.equal(byId.droid.status, 'available');
    assert.equal(byId.droid.latestVersion, '0.19.0');
  });

  it('isolates check failures per runtime while preserving installedVersion', async () => {
    const h = createHarness({
      bins: ['claude', 'codex', 'grok', 'droid'],
      execCli: async (bin, args) => {
        const cmd = [bin, ...args].join(' ');
        if (cmd === 'claude --version') return { ok: true, stdout: '2.1.40\n' };
        if (cmd === 'codex --version') return { ok: true, stdout: '0.114.0\n' };
        if (cmd === 'grok --version') return { ok: true, stdout: '0.3.4\n' };
        if (cmd === 'grok update --check --json') return { ok: true, stdout: 'not valid json{' };
        if (cmd === 'droid --version') return { ok: true, stdout: '0.18.1\n' };
        if (cmd === 'droid update --check') {
          return { ok: false, stdout: '', stderr: 'network unreachable' };
        }
        return { ok: false, stdout: '', stderr: 'unexpected' };
      },
      fetchJson: async (url) => {
        if (url.includes('claude-code')) {
          throw new Error('registry timeout');
        }
        return { ok: true, status: 200, data: { version: '0.115.0' } };
      },
    });

    const res = await h.bridge.checkUpdates();
    const byId = Object.fromEntries(res.items.map((item) => [item.id, item]));

    assert.equal(res.availableCount, 1);

    assert.equal(byId.claude.status, 'error');
    assert.equal(byId.claude.installedVersion, '2.1.40');
    assert.equal(byId.claude.available, false);
    assert.match(byId.claude.error, /timeout/i);

    assert.equal(byId.codex.status, 'available');
    assert.equal(byId.codex.latestVersion, '0.115.0');
    assert.equal(byId.codex.error, null);

    assert.equal(byId.grok.status, 'error');
    assert.equal(byId.grok.installedVersion, '0.3.4');
    assert.equal(byId.grok.available, false);
    assert.ok(byId.grok.error);

    assert.equal(byId.droid.status, 'error');
    assert.equal(byId.droid.installedVersion, '0.18.1');
    assert.equal(byId.droid.available, false);
    assert.match(byId.droid.error, /network unreachable/i);
  });

  it('deduplicates concurrent checkUpdates calls (single-flight) and omits uninstalled runtimes', async () => {
    let fetchCount = 0;
    let releaseFetch;
    const gate = new Promise((resolve) => {
      releaseFetch = resolve;
    });

    const h = createHarness({
      bins: ['claude'],
      execCli: async () => ({ ok: true, stdout: '2.1.40\n' }),
      fetchJson: async () => {
        fetchCount += 1;
        await gate;
        return { ok: true, status: 200, data: { version: '2.1.42' } };
      },
    });

    const p1 = h.bridge.checkUpdates();
    const p2 = h.bridge.checkUpdates();
    releaseFetch();
    const [r1, r2] = await Promise.all([p1, p2]);

    assert.equal(fetchCount, 1);
    assert.deepEqual(r1, r2);
    assert.deepEqual(
      r1.items.map((i) => i.id),
      ['claude'],
    );
  });
});

describe('AgentRuntimes — manual upgrade command resolution', () => {
  it('resolves upgrade commands for all 9 runtimes including aider installer variants and unknown', async () => {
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
      execCli: async () => ({ ok: true, stdout: '1.0.0\n' }),
      fetchJson: async () => ({ ok: true, status: 200, data: { version: '1.0.0' } }),
    });

    const expected = {
      claude: 'claude update',
      codex: 'codex update',
      antigravity: 'agy update',
      opencode: 'opencode upgrade',
      kimi: 'kimi upgrade',
      grok: 'grok update',
      droid: 'droid update',
      cursor: 'cursor-agent update',
    };
    for (const [id, command] of Object.entries(expected)) {
      const resolved = h.runtimes.resolveUpgradeCommand(id);
      assert.equal(resolved.ok, true, id);
      assert.equal(resolved.command, command, id);
      assert.equal(resolved.upgradeCommand, command, id);
      assert.ok(resolved.bin, id);
      assert.ok(Array.isArray(resolved.args), id);
    }

    assert.equal(h.runtimes.resolveUpgradeCommand('missing-rt').ok, false);

    // Unrecognized aider wrapper must be flagged cleanly without guessing.
    const unknownAider = h.runtimes.resolveUpgradeCommand('aider');
    assert.equal(unknownAider.ok, false);
    assert.equal(unknownAider.command, null);
    assert.equal(unknownAider.upgradeCommand, null);
    assert.equal(unknownAider.reason, 'unrecognized-installer');

    const aiderCases = [
      {
        target: ['uv', 'tools', 'aider-chat', 'bin', 'aider'],
        script: '#!/usr/bin/env python3\n',
        installer: 'uv-tool',
        bin: 'uv',
        args: ['tool', 'upgrade', 'aider-chat'],
        command: 'uv tool upgrade aider-chat',
      },
      {
        target: ['pipx', 'venvs', 'aider-chat', 'bin', 'aider'],
        script: '#!/usr/bin/env python3\n',
        installer: 'pipx',
        bin: 'pipx',
        args: ['upgrade', 'aider-chat'],
        command: 'pipx upgrade aider-chat',
      },
      {
        target: ['lib', 'python3.12', 'site-packages', 'aider'],
        script: '#!/usr/bin/env python3\n',
        installer: 'pip',
        bin: 'pip',
        args: ['install', '-U', 'aider-chat'],
        command: 'pip install -U aider-chat',
      },
    ];

    for (const tc of aiderCases) {
      const root = makeTempDir();
      const binDir = path.join(root, 'bin');
      fs.mkdirSync(binDir, { recursive: true });
      const targetFile = makeExecutable(
        path.join(root, ...tc.target.slice(0, -1)),
        tc.target[tc.target.length - 1],
        tc.script,
      );
      fs.symlinkSync(targetFile, path.join(binDir, 'aider'));
      const ah = createHarness({
        pathValue: binDir,
        execCli: async () => ({ ok: true, stdout: 'aider 0.82.0\n' }),
        fetchJson: async () => ({ ok: true, status: 200, data: { info: { version: '0.82.2' } } }),
      });

      const resolved = ah.runtimes.resolveUpgradeCommand('aider');
      assert.equal(resolved.ok, true, tc.installer);
      assert.equal(resolved.installer, tc.installer);
      assert.equal(resolved.bin, tc.bin);
      assert.deepEqual(resolved.args, tc.args);
      assert.equal(resolved.command, tc.command);
      assert.equal(resolved.upgradeCommand, tc.command);

      const state = await ah.bridge.checkUpdates();
      const item = state.items.find((i) => i.id === 'aider');
      assert.equal(item.upgradable, true);
      assert.equal(item.upgradeCommand, tc.command);
      assert.equal(item.upgradeReason, null);
    }

    const unknownState = await h.bridge.checkUpdates();
    const unknownItem = unknownState.items.find((i) => i.id === 'aider');
    assert.equal(unknownItem.upgradable, false);
    assert.equal(unknownItem.upgradeCommand, null);
    assert.equal(unknownItem.upgradeReason, 'unrecognized-installer');
  });

  it('rejects uninstalled or unsupported runtimes and guides unrecognized aider', () => {
    const partial = createHarness({
      bins: ['claude', 'aider'],
      execCli: async () => ({ ok: true, stdout: '1.0.0\n' }),
      fetchJson: async () => ({ ok: true, status: 200, data: { version: '1.0.0' } }),
    });

    // Installed runtime succeeds on both helpers.
    const claudeCmd = partial.runtimes.resolveUpgradeCommand('claude');
    assert.equal(claudeCmd.ok, true);
    assert.equal(claudeCmd.command, 'claude update');
    const claudeTerm = partial.runtimes.resolveUpgradeTerminalCommand('claude');
    assert.equal(claudeTerm.ok, true);
    assert.equal(claudeTerm.command, 'claude update');
    assert.equal(claudeTerm.fallback, false);

    // Known definition missing from PATH must be rejected cleanly.
    const missingBin = partial.runtimes.resolveUpgradeCommand('codex');
    assert.equal(missingBin.ok, false);
    assert.equal(missingBin.command, null);
    assert.equal(missingBin.reason, 'not-installed');
    const missingBinTerm = partial.runtimes.resolveUpgradeTerminalCommand('codex');
    assert.equal(missingBinTerm.ok, false);
    assert.equal(missingBinTerm.command, null);
    assert.equal(missingBinTerm.reason, 'not-installed');

    // Unknown or non-string IDs are rejected cleanly.
    for (const bad of ['missing-rt', '', null, undefined, 42]) {
      const res = partial.runtimes.resolveUpgradeTerminalCommand(bad);
      assert.equal(res.ok, false);
      assert.equal(res.command, null);
      assert.equal(res.reason, 'unknown-runtime');
    }

    // Unrecognized aider wrapper stays non-upgradable for auto/manual upgrade,
    // while resolveUpgradeTerminalCommand returns safe, non-mutating guidance.
    const aiderAuto = partial.runtimes.resolveUpgradeCommand('aider');
    assert.equal(aiderAuto.ok, false);
    assert.equal(aiderAuto.command, null);
    assert.equal(aiderAuto.reason, 'unrecognized-installer');

    const aiderTerm = partial.runtimes.resolveUpgradeTerminalCommand('aider');
    assert.equal(aiderTerm.ok, true);
    assert.equal(aiderTerm.fallback, true);
    assert.equal(aiderTerm.reason, 'unrecognized-installer');
    assert.match(aiderTerm.command, /^printf '%s\\n' /);
    assert.match(aiderTerm.command, /aider/);
    assert.doesNotMatch(aiderTerm.command, /^uv |^pipx |^pip /);

    // Runtime definition without updates.upgrade is rejected cleanly.
    const customDir = makeTempDir('tabdesk-rt-noupg-');
    const binDir = path.join(customDir, 'bin');
    makeExecutable(binDir, 'noop-agent');
    const custom = createAgentRuntimes({
      homeDir: path.join(customDir, 'home'),
      userDataDir: path.join(customDir, 'userdata'),
      env: { PATH: binDir },
      definitions: [
        {
          id: 'noop',
          label: 'Noop',
          bin: 'noop-agent',
          launch: { baseArgs: [] },
        },
      ],
    });
    assert.equal(custom.resolveUpgradeCommand('noop').ok, false);
    assert.equal(custom.resolveUpgradeCommand('noop').reason, 'unsupported');
    assert.equal(custom.resolveUpgradeTerminalCommand('noop').ok, false);
    assert.equal(custom.resolveUpgradeTerminalCommand('noop').reason, 'unsupported');
    custom.dispose();
  });
});

describe('kit non-interactive upgrade execution helper', () => {
  it('caps combined output tail to ~4 KB preserving the trailing bytes', () => {
    const big = 'HEAD-' + 'a'.repeat(5000) + '-TAIL';
    const tail = kit.truncateOutputTail(big, 4096);
    assert.ok(Buffer.byteLength(tail, 'utf8') <= 4096);
    assert.equal(tail.endsWith('-TAIL'), true);
    assert.equal(tail.includes('HEAD-'), false);

    // Multi-byte UTF-8 boundary stays valid.
    const utf8 = 'é'.repeat(2500);
    const utf8Tail = kit.truncateOutputTail(utf8, 4096);
    assert.ok(Buffer.byteLength(utf8Tail, 'utf8') <= 4096);
    assert.equal(utf8Tail.includes('\uFFFD'), false);

    assert.equal(kit.truncateOutputTail('short', 4096), 'short');
    assert.equal(kit.truncateOutputTail('', 4096), '');
  });

  it('closes stdin, sets CI=1, captures bounded stdout/stderr tail, handles non-zero exit and timeout', async () => {
    const dir = makeTempDir();
    const okScript = makeExecutable(
      dir,
      'fake-ok',
      [
        '#!/bin/sh',
        'STDIN_DATA=$(cat)',
        'echo "CI=$CI"',
        'echo "STDIN_LEN=${#STDIN_DATA}"',
        'printf "%0.sX" $(seq 1 5000)',
        'echo ""',
        'echo "STDERR_TAIL" >&2',
      ].join('\n'),
    );
    const failScript = makeExecutable(
      dir,
      'fake-fail',
      '#!/bin/sh\necho "boom-out"\necho "boom-err" >&2\nexit 7\n',
    );
    const hangScript = makeExecutable(dir, 'fake-hang', '#!/bin/sh\nexec sleep 5\n');

    const runUpgrade = kit.createDefaultExecUpgrade(() => ({ PATH: process.env.PATH }));

    const okRes = await runUpgrade(okScript, []);
    assert.equal(okRes.ok, true);
    assert.equal(okRes.timedOut, false);
    assert.equal(okRes.code, 0);
    assert.ok(Buffer.byteLength(okRes.output, 'utf8') <= 4096);
    assert.match(okRes.output, /STDERR_TAIL/);

    const envCheckScript = makeExecutable(
      dir,
      'fake-env',
      '#!/bin/sh\nSTDIN_DATA=$(cat)\necho "CI=$CI STDIN_LEN=${#STDIN_DATA}"\n',
    );
    const envRes = await runUpgrade(envCheckScript, []);
    assert.equal(envRes.ok, true);
    assert.match(envRes.output, /CI=1 STDIN_LEN=0/);

    const failRes = await runUpgrade(failScript, []);
    assert.equal(failRes.ok, false);
    assert.equal(failRes.timedOut, false);
    assert.equal(failRes.code, 7);
    assert.match(failRes.output, /boom-out/);
    assert.match(failRes.output, /boom-err/);

    const timeoutRes = await runUpgrade(hangScript, [], { timeout: 150 });
    assert.equal(timeoutRes.ok, false);
    assert.equal(timeoutRes.timedOut, true);
  });
});

describe('AgentRuntimes — sequential update queue, verification, and session confirmation', () => {
  it('runs upgrades sequentially in FIFO order, deduplicates in-flight requests, and isolates failures', async () => {
    const versions = { claude: '1.0.0', codex: '2.0.0', opencode: '3.0.0' };
    const order = [];
    let inFlight = 0;
    let maxInFlight = 0;
    const statusHistory = { claude: [], codex: [], opencode: [] };
    const gates = {};

    const h = createHarness({
      bins: ['claude', 'codex', 'opencode'],
      execCli: async (bin, args) => {
        if (args[0] === '--version') return { ok: true, stdout: `${versions[bin]}\n` };
        return { ok: false, stdout: '', stderr: 'unexpected' };
      },
      fetchJson: async (url) => {
        if (url.includes('claude-code')) return { ok: true, status: 200, data: { version: '1.1.0' } };
        if (url.includes('codex')) return { ok: true, status: 200, data: { version: '2.1.0' } };
        if (url.includes('opencode')) return { ok: true, status: 200, data: { tag_name: 'v3.1.0' } };
        return { ok: false, status: 404, data: null };
      },
      execUpgrade: async (bin) => {
        order.push(`start:${bin}`);
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        if (gates[bin]) await gates[bin].promise;
        inFlight -= 1;
        order.push(`end:${bin}`);
        if (bin === 'codex') {
          return {
            ok: false,
            code: 1,
            timedOut: false,
            output: 'X'.repeat(6000) + 'CODEX_FAIL_TAIL',
            error: new Error('codex boom'),
          };
        }
        if (bin === 'claude') versions.claude = '1.1.0';
        if (bin === 'opencode') versions.opencode = '3.1.0';
        return { ok: true, code: 0, timedOut: false, output: 'ok', error: null };
      },
    });

    const makeGate = () => {
      let release;
      const promise = new Promise((r) => {
        release = r;
      });
      return { promise, release };
    };
    gates.claude = makeGate();
    gates.codex = makeGate();
    gates.opencode = makeGate();

    await h.bridge.checkUpdates();

    const off = h.bridge.onChanged((ev) => {
      if (ev.type !== 'updates') return;
      for (const item of ev.updates.items) {
        const list = statusHistory[item.id];
        if (list && list[list.length - 1] !== item.updateStatus) {
          list.push(item.updateStatus);
        }
      }
    });

    const r1 = await h.bridge.updateRuntime('claude');
    const dup = await h.bridge.updateRuntime('claude');
    const r2 = await h.bridge.updateRuntime('codex');
    const r3 = await h.bridge.updateRuntime('opencode');

    assert.deepEqual(r1, { ok: true, queued: ['claude'], skipped: [] });
    assert.deepEqual(dup, { ok: true, queued: [], skipped: ['claude'] });
    assert.deepEqual(r2, { ok: true, queued: ['codex'], skipped: [] });
    assert.deepEqual(r3, { ok: true, queued: ['opencode'], skipped: [] });

    gates.claude.release();
    gates.codex.release();
    gates.opencode.release();
    await h.runtimes.whenUpdatesIdle();
    off();

    assert.equal(maxInFlight, 1);
    assert.deepEqual(order, [
      'start:claude',
      'end:claude',
      'start:codex',
      'end:codex',
      'start:opencode',
      'end:opencode',
    ]);
    assert.deepEqual(
      h.calls.upgrade.map((c) => [c.bin, c.args]),
      [
        ['claude', ['update']],
        ['codex', ['update']],
        ['opencode', ['upgrade']],
      ],
    );
    assert.ok(h.calls.upgrade.every((c) => c.opts.timeout === 180_000));

    // Check status progression
    assert.deepEqual(statusHistory.claude, ['queued', 'updating', 'done']);
    assert.deepEqual(statusHistory.codex, ['idle', 'queued', 'updating', 'error']);
    assert.deepEqual(statusHistory.opencode, ['idle', 'queued', 'updating', 'done']);

    const finalState = h.bridge.getUpdateState();
    const byId = Object.fromEntries(finalState.items.map((i) => [i.id, i]));
    assert.equal(byId.claude.installedVersion, '1.1.0');
    assert.equal(byId.claude.available, false);
    assert.equal(byId.claude.status, 'current');
    assert.equal(byId.claude.updateStatus, 'done');

    assert.equal(byId.codex.installedVersion, '2.0.0');
    assert.equal(byId.codex.available, true);
    assert.equal(byId.codex.status, 'available');
    assert.equal(byId.codex.updateStatus, 'error');
    assert.ok(Buffer.byteLength(byId.codex.updateOutput, 'utf8') <= 4096);
    assert.match(byId.codex.updateOutput, /CODEX_FAIL_TAIL/);

    assert.equal(byId.opencode.installedVersion, '3.1.0');
    assert.equal(byId.opencode.available, false);
    assert.equal(byId.opencode.status, 'current');
    assert.equal(byId.opencode.updateStatus, 'done');
    assert.equal(finalState.availableCount, 1);

    // Every upgrade re-reads --version from disk (3 initial + 3 post-update).
    assert.equal(h.calls.exec.filter((c) => c.args[0] === '--version').length, 6);
  });

  it('flags checkable runtime as error if version still lags behind latest after exit 0, and refreshes trigger-only runtimes on exit 0', async () => {
    const versions = { claude: '1.0.0', agy: '0.1.0', droid: '0.5.0' };
    const h = createHarness({
      bins: ['claude', 'agy', 'droid'],
      execCli: async (bin, args) => {
        if (args[0] === '--version') return { ok: true, stdout: `${versions[bin]}\n` };
        if (bin === 'droid' && args[0] === 'update' && args[1] === '--check') {
          return { ok: true, stdout: 'Update available: 0.5.0 -> 0.6.0\n' };
        }
        return { ok: false, stdout: '', stderr: 'unexpected' };
      },
      fetchJson: async (url) => {
        if (url.includes('claude-code')) return { ok: true, status: 200, data: { version: '1.2.0' } };
        return { ok: false, status: 404, data: null };
      },
      execUpgrade: async (bin) => {
        if (bin === 'claude') {
          // Exit 0, but still stuck at 1.0.0!
          return { ok: true, code: 0, timedOut: false, output: 'No-op installer output' };
        }
        if (bin === 'agy') {
          versions.agy = '0.2.0';
          return { ok: true, code: 0, timedOut: false, output: 'Updated agy' };
        }
        if (bin === 'droid') {
          return { ok: false, code: null, timedOut: true, output: 'hanging...' };
        }
        return { ok: false, code: 1, timedOut: false, output: '' };
      },
    });

    await h.bridge.checkUpdates();
    await h.bridge.updateRuntime('claude');
    await h.bridge.updateRuntime('antigravity');
    await h.bridge.updateRuntime('droid');
    await h.runtimes.whenUpdatesIdle();

    const byId = Object.fromEntries(h.bridge.getUpdateState().items.map((i) => [i.id, i]));
    assert.equal(byId.claude.updateStatus, 'error');
    assert.match(byId.claude.updateError, /1\.0\.0/);
    assert.match(byId.claude.updateError, /1\.2\.0/);
    assert.equal(byId.claude.available, true);
    assert.equal(byId.claude.updateOutput, 'No-op installer output');

    assert.equal(byId.antigravity.updateStatus, 'done');
    assert.equal(byId.antigravity.installedVersion, '0.2.0');
    assert.equal(byId.antigravity.checkable, false);
    assert.equal(byId.antigravity.status, 'uncheckable');

    assert.equal(byId.droid.updateStatus, 'error');
    assert.match(byId.droid.updateError, /timed out/i);
    assert.equal(byId.droid.updateOutput, 'hanging...');
  });

  it('fails post-update verification when a checkable runtime has null latestVersion and unreadable --version', async () => {
    let postUpgrade = false;
    const h = createHarness({
      bins: ['grok'],
      execCli: async (bin, args) => {
        if (bin === 'grok' && args[0] === '--version') {
          return postUpgrade
            ? { ok: true, stdout: 'unknown banner\n' }
            : { ok: true, stdout: '0.3.0\n' };
        }
        if (bin === 'grok' && args[0] === 'update' && args[1] === '--check') {
          return {
            ok: true,
            stdout: JSON.stringify({ currentVersion: '0.3.0', updateAvailable: true }),
          };
        }
        return { ok: false, stdout: '', stderr: 'unexpected' };
      },
      execUpgrade: async () => {
        postUpgrade = true;
        return { ok: true, code: 0, timedOut: false, output: 'done' };
      },
    });

    const checked = await h.bridge.checkUpdates();
    const initial = checked.items.find((i) => i.id === 'grok');
    assert.equal(initial.checkable, true);
    assert.equal(initial.latestVersion, null);
    assert.equal(initial.available, true);

    await h.bridge.updateRuntime('grok');
    await h.runtimes.whenUpdatesIdle();

    const after = h.bridge.getUpdateState().items.find((i) => i.id === 'grok');
    assert.equal(after.updateStatus, 'error');
    assert.match(after.updateError, /Could not parse installed version|Could not verify installed version/i);
    assert.equal(after.updateOutput, 'done');
  });

  it('requires explicit confirmation when target runtimes have active Sessions and excludes trigger-only or unrecognized aider from Update all', async () => {
    let counts = { claude: 2, codex: 0, antigravity: 1 };
    const versions = { claude: '1.0.0', codex: '2.0.0', agy: '0.1.0', aider: '0.80.0' };

    const h = createHarness({
      bins: ['claude', 'codex', 'agy', 'aider'],
      getActiveSessionCounts: () => ({ ...counts }),
      execCli: async (bin, args) => {
        if (args[0] === '--version') return { ok: true, stdout: `${versions[bin]}\n` };
        return { ok: false, stdout: '', stderr: 'unexpected' };
      },
      fetchJson: async (url) => {
        if (url.includes('claude-code')) return { ok: true, status: 200, data: { version: '1.1.0' } };
        if (url.includes('codex')) return { ok: true, status: 200, data: { version: '2.1.0' } };
        if (url.includes('aider-chat')) return { ok: true, status: 200, data: { info: { version: '0.82.0' } } };
        return { ok: false, status: 404, data: null };
      },
      execUpgrade: async (bin) => {
        if (bin === 'claude') versions.claude = '1.1.0';
        if (bin === 'codex') versions.codex = '2.1.0';
        return { ok: true, code: 0, timedOut: false, output: 'ok' };
      },
    });

    const checked = await h.bridge.checkUpdates();
    const byId = Object.fromEntries(checked.items.map((i) => [i.id, i]));
    assert.equal(byId.claude.activeSessions, 2);
    assert.equal(byId.codex.activeSessions, 0);
    assert.equal(byId.antigravity.activeSessions, 1);
    assert.equal(byId.aider.upgradable, false);

    // Unrecognized aider refuses update cleanly without spawning.
    const aiderRes = await h.bridge.updateRuntime('aider', { confirmed: true });
    assert.equal(aiderRes.ok, false);
    assert.equal(aiderRes.reason, 'unrecognized-installer');
    assert.equal(h.calls.upgrade.length, 0);

    // Single busy runtime requires confirmation.
    const askSingle = await h.bridge.updateRuntime('claude');
    assert.deepEqual(askSingle, {
      ok: false,
      needsConfirmation: true,
      busy: [{ id: 'claude', name: 'Claude Code', count: 2 }],
    });
    assert.equal(h.calls.upgrade.length, 0);

    // Update all flags only busy checkable+available+upgradable targets (claude, NOT agy/aider).
    const askAll = await h.bridge.updateAllRuntimes();
    assert.deepEqual(askAll, {
      ok: false,
      needsConfirmation: true,
      busy: [{ id: 'claude', name: 'Claude Code', count: 2 }],
    });
    assert.equal(h.calls.upgrade.length, 0);

    // Confirmed Update all enqueues claude and codex only (not trigger-only agy, not unrecognized aider).
    const okAll = await h.bridge.updateAllRuntimes({ confirmed: true });
    assert.deepEqual(okAll, { ok: true, queued: ['claude', 'codex'], skipped: [] });
    await h.runtimes.whenUpdatesIdle();
    assert.deepEqual(
      h.calls.upgrade.map((c) => c.bin),
      ['claude', 'codex'],
    );

    // Active sessions are re-read right before enqueueing.
    counts = { claude: 0, codex: 0, antigravity: 0 };
    const agyRes = await h.bridge.updateRuntime('antigravity');
    assert.deepEqual(agyRes, { ok: true, queued: ['antigravity'], skipped: [] });
    await h.runtimes.whenUpdatesIdle();
    assert.equal(h.calls.upgrade.length, 3);
  });
});

describe('Agent Runtime auto-update when idle (#20)', () => {
  it('auto-enqueues only checkable, available, upgradable idle runtimes when autoUpdateRuntimes is true', async () => {
    const versions = {
      claude: '1.0.0',
      codex: '2.0.0',
      opencode: '1.5.0',
      agy: '0.1.0',
      kimi: '0.2.0',
      'cursor-agent': '0.3.0',
      aider: '0.80.0',
    };
    const h = createHarness({
      bins: ['claude', 'codex', 'opencode', 'agy', 'kimi', 'cursor-agent', 'aider'],
      settings: { autoUpdateRuntimes: true },
      getActiveSessionCounts: () => ({}),
      execCli: async (bin, args) => {
        if (args[0] === '--version') return { ok: true, stdout: `${versions[bin]}\n` };
        return { ok: false, stdout: '', stderr: 'unexpected' };
      },
      fetchJson: async (url) => {
        if (url.includes('claude-code')) return { ok: true, status: 200, data: { version: '1.1.0' } };
        if (url.includes('codex')) return { ok: true, status: 200, data: { version: '2.0.0' } };
        if (url.includes('opencode')) return { ok: true, status: 200, data: { tag_name: 'v1.6.0' } };
        if (url.includes('aider-chat')) return { ok: true, status: 200, data: { info: { version: '0.82.0' } } };
        return { ok: false, status: 404, data: null };
      },
      execUpgrade: async (bin) => {
        if (bin === 'claude') versions.claude = '1.1.0';
        if (bin === 'opencode') versions.opencode = '1.6.0';
        return { ok: true, code: 0, timedOut: false, output: 'ok' };
      },
    });

    await h.bridge.checkUpdates();
    await h.runtimes.whenUpdatesIdle();

    // Only claude and opencode are checkable + available + upgradable.
    // codex is current; agy/kimi/cursor-agent are trigger-only; aider has unrecognized installer.
    assert.deepEqual(
      h.calls.upgrade.map((c) => c.bin),
      ['claude', 'opencode'],
    );
    const byId = Object.fromEntries(h.bridge.getUpdateState().items.map((i) => [i.id, i]));
    assert.equal(byId.claude.updateStatus, 'done');
    assert.equal(byId.claude.available, false);
    assert.equal(byId.opencode.updateStatus, 'done');
    assert.equal(byId.opencode.available, false);
    assert.equal(byId.codex.updateStatus, 'idle');
    assert.equal(byId.antigravity.updateStatus, 'idle');
    assert.equal(byId.kimi.updateStatus, 'idle');
    assert.equal(byId.cursor.updateStatus, 'idle');
    assert.equal(byId.aider.updateStatus, 'idle');
  });

  it('defers busy eligible runtimes and auto-enqueues them sequentially when their last Session closes', async () => {
    let counts = { claude: 2, codex: 1 };
    const versions = { claude: '1.0.0', codex: '2.0.0' };
    const events = [];

    const h = createHarness({
      bins: ['claude', 'codex'],
      settings: { autoUpdateRuntimes: true },
      getActiveSessionCounts: () => ({ ...counts }),
      execCli: async (bin, args) => {
        if (args[0] === '--version') return { ok: true, stdout: `${versions[bin]}\n` };
        return { ok: false, stdout: '', stderr: 'unexpected' };
      },
      fetchJson: async (url) => {
        if (url.includes('claude-code')) return { ok: true, status: 200, data: { version: '1.1.0' } };
        if (url.includes('codex')) return { ok: true, status: 200, data: { version: '2.1.0' } };
        return { ok: false, status: 404, data: null };
      },
      execUpgrade: async (bin) => {
        if (bin === 'claude') versions.claude = '1.1.0';
        if (bin === 'codex') versions.codex = '2.1.0';
        return { ok: true, code: 0, timedOut: false, output: 'ok' };
      },
    });
    h.bridge.onChanged((ev) => {
      if (ev && ev.type === 'updates') events.push(ev.updates);
    });

    const checked = await h.bridge.checkUpdates();
    assert.equal(h.calls.upgrade.length, 0);
    const byId = Object.fromEntries(checked.items.map((i) => [i.id, i]));
    assert.equal(byId.claude.updateStatus, 'deferred');
    assert.equal(byId.claude.deferred, true);
    assert.equal(byId.codex.updateStatus, 'deferred');
    assert.equal(byId.codex.deferred, true);

    // One Claude session closes, one remains -> still deferred.
    counts = { claude: 1, codex: 1 };
    await h.runtimes.onSessionsChanged();
    await h.runtimes.whenUpdatesIdle();
    assert.equal(h.calls.upgrade.length, 0);
    const midById = Object.fromEntries(h.bridge.getUpdateState().items.map((i) => [i.id, i]));
    assert.equal(midById.claude.updateStatus, 'deferred');
    assert.equal(midById.claude.activeSessions, 1);

    // Last Claude session closes -> Claude auto-enqueues and finishes; Codex stays deferred.
    counts = { claude: 0, codex: 1 };
    events.length = 0;
    await h.runtimes.onSessionsChanged();
    await h.runtimes.whenUpdatesIdle();
    assert.deepEqual(
      h.calls.upgrade.map((c) => c.bin),
      ['claude'],
    );
    const afterClaude = Object.fromEntries(h.bridge.getUpdateState().items.map((i) => [i.id, i]));
    assert.equal(afterClaude.claude.updateStatus, 'done');
    assert.equal(afterClaude.claude.deferred, false);
    assert.equal(afterClaude.claude.available, false);
    assert.equal(afterClaude.codex.updateStatus, 'deferred');
    assert.equal(afterClaude.codex.deferred, true);
    assert.equal(events.at(-1).availableCount, 1);

    // Last Codex session closes -> Codex auto-enqueues and finishes; availableCount drops to 0.
    counts = { claude: 0, codex: 0 };
    await h.runtimes.onSessionsChanged();
    await h.runtimes.whenUpdatesIdle();
    assert.deepEqual(
      h.calls.upgrade.map((c) => c.bin),
      ['claude', 'codex'],
    );
    const finalState = h.bridge.getUpdateState();
    assert.equal(finalState.availableCount, 0);
    const afterCodex = Object.fromEntries(finalState.items.map((i) => [i.id, i]));
    assert.equal(afterCodex.codex.updateStatus, 'done');
    assert.equal(afterCodex.codex.deferred, false);
  });

  it('clears pending deferrals when autoUpdateRuntimes is disabled without interrupting in-flight updates', async () => {
    let counts = { claude: 0, codex: 1 };
    const versions = { claude: '1.0.0', codex: '2.0.0' };
    let releaseClaudeUpgrade;
    const claudeStarted = new Promise((resolve) => {
      releaseClaudeUpgrade = { started: resolve };
    });
    let finishClaude;
    const claudeGate = new Promise((resolve) => {
      finishClaude = resolve;
    });

    const h = createHarness({
      bins: ['claude', 'codex'],
      settings: { autoUpdateRuntimes: true },
      getActiveSessionCounts: () => ({ ...counts }),
      execCli: async (bin, args) => {
        if (args[0] === '--version') return { ok: true, stdout: `${versions[bin]}\n` };
        return { ok: false, stdout: '', stderr: 'unexpected' };
      },
      fetchJson: async (url) => {
        if (url.includes('claude-code')) return { ok: true, status: 200, data: { version: '1.1.0' } };
        if (url.includes('codex')) return { ok: true, status: 200, data: { version: '2.1.0' } };
        return { ok: false, status: 404, data: null };
      },
      execUpgrade: async (bin) => {
        if (bin === 'claude') {
          releaseClaudeUpgrade.started();
          await claudeGate;
          versions.claude = '1.1.0';
          return { ok: true, code: 0, timedOut: false, output: 'claude updated' };
        }
        versions.codex = '2.1.0';
        return { ok: true, code: 0, timedOut: false, output: 'codex updated' };
      },
    });

    await h.bridge.checkUpdates();
    await claudeStarted;

    // Claude is actively updating; Codex is deferred.
    const mid = Object.fromEntries(h.bridge.getUpdateState().items.map((i) => [i.id, i]));
    assert.equal(mid.claude.updateStatus, 'updating');
    assert.equal(mid.codex.updateStatus, 'deferred');
    assert.equal(mid.codex.deferred, true);

    // Disable auto-update while Claude is in flight.
    h.settings.set('autoUpdateRuntimes', false);
    h.runtimes.setAutoUpdateEnabled(false);

    const afterDisable = Object.fromEntries(h.bridge.getUpdateState().items.map((i) => [i.id, i]));
    assert.equal(afterDisable.claude.updateStatus, 'updating');
    assert.equal(afterDisable.codex.updateStatus, 'idle');
    assert.equal(afterDisable.codex.deferred, false);

    // Closing Codex's last session must NOT auto-enqueue it now.
    counts = { claude: 0, codex: 0 };
    await h.runtimes.onSessionsChanged();

    // Finish Claude; verify Claude completes cleanly and Codex never ran.
    finishClaude();
    await h.runtimes.whenUpdatesIdle();

    assert.deepEqual(
      h.calls.upgrade.map((c) => c.bin),
      ['claude'],
    );
    const finalById = Object.fromEntries(h.bridge.getUpdateState().items.map((i) => [i.id, i]));
    assert.equal(finalById.claude.updateStatus, 'done');
    assert.equal(finalById.codex.updateStatus, 'idle');
    assert.equal(finalById.codex.available, true);
  });

  it('clears a deferred state when the user manually confirms an update', async () => {
    const counts = { codex: 1 };
    const versions = { codex: '2.0.0' };
    const h = createHarness({
      bins: ['codex'],
      settings: { autoUpdateRuntimes: true },
      getActiveSessionCounts: () => ({ ...counts }),
      execCli: async (bin, args) => {
        if (args[0] === '--version') return { ok: true, stdout: `${versions[bin]}\n` };
        return { ok: false, stdout: '', stderr: 'unexpected' };
      },
      fetchJson: async () => ({ ok: true, status: 200, data: { version: '2.1.0' } }),
      execUpgrade: async () => {
        versions.codex = '2.1.0';
        return { ok: true, code: 0, timedOut: false, output: 'ok' };
      },
    });

    await h.bridge.checkUpdates();
    const before = Object.fromEntries(h.bridge.getUpdateState().items.map((i) => [i.id, i]));
    assert.equal(before.codex.updateStatus, 'deferred');

    const ask = await h.bridge.updateRuntime('codex');
    assert.equal(ask.needsConfirmation, true);

    const res = await h.bridge.updateRuntime('codex', { confirmed: true });
    assert.deepEqual(res, { ok: true, queued: ['codex'], skipped: [] });
    await h.runtimes.whenUpdatesIdle();

    const after = Object.fromEntries(h.bridge.getUpdateState().items.map((i) => [i.id, i]));
    assert.equal(after.codex.updateStatus, 'done');
    assert.equal(after.codex.deferred, false);
    assert.equal(after.codex.available, false);
  });

  it('preserves unresolved upgrade errors across re-checks while outdated or trigger-only, and clears once current', async () => {
    const versions = { claude: '1.0.0', agy: '0.1.0' };
    const h = createHarness({
      bins: ['claude', 'agy'],
      execCli: async (bin, args) => {
        if (args[0] === '--version') return { ok: true, stdout: `${versions[bin]}\n` };
        return { ok: false, stdout: '', stderr: 'unexpected' };
      },
      fetchJson: async () => ({ ok: true, status: 200, data: { version: '1.2.0' } }),
      execUpgrade: async (bin) => ({
        ok: false,
        code: 1,
        timedOut: false,
        output: `${bin} stderr tail`,
        error: new Error(`${bin} upgrade failed`),
      }),
    });

    await h.bridge.checkUpdates();
    await h.bridge.updateRuntime('claude');
    await h.bridge.updateRuntime('antigravity');
    await h.runtimes.whenUpdatesIdle();

    const failed = Object.fromEntries(h.bridge.getUpdateState().items.map((i) => [i.id, i]));
    assert.equal(failed.claude.updateStatus, 'error');
    assert.equal(failed.antigravity.updateStatus, 'error');

    // Re-check while claude is still outdated and agy is trigger-only -> keep errors.
    await h.bridge.checkUpdates();
    const rechecked = Object.fromEntries(h.bridge.getUpdateState().items.map((i) => [i.id, i]));
    assert.equal(rechecked.claude.updateStatus, 'error');
    assert.match(rechecked.claude.updateError, /claude upgrade failed/);
    assert.equal(rechecked.claude.updateOutput, 'claude stderr tail');
    assert.equal(rechecked.antigravity.updateStatus, 'error');
    assert.match(rechecked.antigravity.updateError, /agy upgrade failed/);
    assert.equal(rechecked.antigravity.updateOutput, 'agy stderr tail');

    // Once claude is updated externally to 1.2.0, re-check clears its error to idle.
    versions.claude = '1.2.0';
    await h.bridge.checkUpdates();
    const cleared = Object.fromEntries(h.bridge.getUpdateState().items.map((i) => [i.id, i]));
    assert.equal(cleared.claude.status, 'current');
    assert.equal(cleared.claude.available, false);
    assert.equal(cleared.claude.updateStatus, 'idle');
    assert.equal(cleared.claude.updateError, null);
    assert.equal(cleared.claude.updateOutput, null);
    assert.equal(cleared.antigravity.updateStatus, 'error');
  });

  it('does not auto-enqueue updates on manual checkUpdates while clearing stale deferrals', async () => {
    let counts = { claude: 1 };
    const versions = { claude: '1.0.0', codex: '2.0.0' };
    const h = createHarness({
      bins: ['claude', 'codex'],
      settings: { autoUpdateRuntimes: true },
      getActiveSessionCounts: () => ({ ...counts }),
      execCli: async (bin, args) => {
        if (args[0] === '--version') return { ok: true, stdout: `${versions[bin]}\n` };
        return { ok: false, stdout: '', stderr: 'unexpected' };
      },
      fetchJson: async (url) => {
        if (url.includes('claude-code')) return { ok: true, status: 200, data: { version: '1.1.0' } };
        if (url.includes('codex')) return { ok: true, status: 200, data: { version: '2.1.0' } };
        return { ok: false, status: 404, data: null };
      },
      execUpgrade: async (bin) => {
        if (bin === 'claude') versions.claude = '1.1.0';
        if (bin === 'codex') versions.codex = '2.1.0';
        return { ok: true, code: 0, timedOut: false, output: 'ok' };
      },
    });

    // Manual check finds available updates but must NOT auto-enqueue idle codex.
    const manual = await h.bridge.checkUpdates({ trigger: 'manual' });
    await h.runtimes.whenUpdatesIdle();
    assert.equal(h.calls.upgrade.length, 0);
    const manualById = Object.fromEntries(manual.items.map((i) => [i.id, i]));
    assert.equal(manualById.claude.available, true);
    assert.equal(manualById.claude.updateStatus, 'idle');
    assert.equal(manualById.codex.available, true);
    assert.equal(manualById.codex.updateStatus, 'idle');

    // Background check defers busy claude and auto-enqueues idle codex.
    await h.bridge.checkUpdates();
    await h.runtimes.whenUpdatesIdle();
    assert.deepEqual(
      h.calls.upgrade.map((c) => c.bin),
      ['codex'],
    );
    const bgById = Object.fromEntries(h.bridge.getUpdateState().items.map((i) => [i.id, i]));
    assert.equal(bgById.claude.updateStatus, 'deferred');
    assert.equal(bgById.claude.deferred, true);

    // Manual re-check after claude is updated externally clears its stale deferral
    // without enqueueing anything new.
    versions.claude = '1.1.0';
    counts = { claude: 0 };
    await h.bridge.checkUpdates({ trigger: 'manual' });
    await h.runtimes.whenUpdatesIdle();
    assert.deepEqual(
      h.calls.upgrade.map((c) => c.bin),
      ['codex'],
    );
    const afterManual = Object.fromEntries(h.bridge.getUpdateState().items.map((i) => [i.id, i]));
    assert.equal(afterManual.claude.available, false);
    assert.equal(afterManual.claude.updateStatus, 'idle');
    assert.equal(afterManual.claude.deferred, false);
  });
});
