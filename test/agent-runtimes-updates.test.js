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

function createHarness({ bins = [], pathValue, execCli, fetchJson, startTime } = {}) {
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

  const calls = { exec: [], fetch: [] };
  const wrappedExec = async (bin, args = [], opts = {}) => {
    calls.exec.push({ bin, args: [...args], opts });
    if (execCli) return execCli(bin, args, opts);
    return { ok: false, stdout: '', stderr: 'unexpected exec' };
  };
  const wrappedFetch = async (url, opts = {}) => {
    calls.fetch.push({ url, opts });
    if (fetchJson) return fetchJson(url, opts);
    return { ok: false, status: 500, data: null, error: new Error('unexpected fetch') };
  };

  const runtimes = createAgentRuntimes({
    homeDir,
    userDataDir,
    env: { PATH: pathValue !== undefined ? pathValue : binDir },
    ports: {
      clock,
      watchFile: () => () => {},
      execCli: wrappedExec,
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
              upToDate: true,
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
