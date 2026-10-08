const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const plugins = require('../extensions/plugins');
const { readJson } = require('../extensions/common');

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tabdesk-plugins-'));
  const projectPath = path.join(home, 'project');
  fs.mkdirSync(projectPath);
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return { home, projectPath };
}

function context(base, handlers = {}) {
  const calls = [];
  const ctx = {
    ...base,
    agents: [
      { id: 'codex', label: 'Codex' },
      { id: 'claude', label: 'Claude' },
      { id: 'antigravity', label: 'Antigravity' },
      { id: 'grok', label: 'Grok' },
      { id: 'droid', label: 'Droid' },
      { id: 'opencode', label: 'OpenCode' },
    ],
    warnings: [],
    calls,
    run: async (bin, argv, options = {}) => {
      calls.push({ bin, argv, cwd: options.cwd });
      if (handlers.run) return handlers.run(bin, argv, options, calls);
      return { stdout: '[]', stderr: '' };
    },
    rpc: async (method, params, options) => {
      calls.push({ method, params, options });
      if (handlers.rpc) return handlers.rpc(method, params, options, calls);
      return { status: 'ok' };
    },
  };
  return ctx;
}

function json(value) {
  return { stdout: JSON.stringify(value), stderr: '' };
}

test('Claude inventory follows native JSON, scope, policy and installed manifest skills', async (t) => {
  const base = fixture(t);
  const installed = path.join(
    base.home,
    '.claude',
    'plugins',
    'cache',
    'fixture-marketplace',
    'fixture',
    '1.0.0',
  );
  fs.mkdirSync(path.join(installed, '.claude-plugin'), { recursive: true });
  fs.mkdirSync(path.join(installed, 'skills', 'review'), { recursive: true });
  fs.writeFileSync(
    path.join(installed, '.claude-plugin', 'plugin.json'),
    JSON.stringify({
      name: 'Fixture',
      version: '1.0.0',
      description: 'Fixture plugin',
      commands: ['commands/review.md'],
      hooks: { PostToolUse: [] },
    }),
  );
  fs.writeFileSync(
    path.join(installed, 'skills', 'review', 'SKILL.md'),
    '---\nname: review\ndescription: Reviews a change\n---\n\n# Review\n',
  );
  const ctx = context(base, {
    run: async (bin, argv, options, calls) => {
      calls.push({ bin, argv, cwd: options.cwd });
      if (bin !== 'claude') return json([]);
      const projectScope = options.cwd === base.projectPath;
      if (argv.includes('--available'))
        return json({
          available: [
            {
              pluginId: 'fixture@fixture-marketplace',
              name: 'Fixture',
              marketplaceName: 'fixture-marketplace',
              version: '1.0.0',
              installed: false,
              description: 'Native description',
            },
          ],
        });
      return json([
        {
          pluginId: 'fixture@fixture-marketplace',
          name: 'Fixture',
          marketplaceName: 'fixture-marketplace',
          version: '1.0.0',
          installed: true,
          enabled: !projectScope,
          scope: projectScope ? 'project' : 'user',
          installPath: installed,
          description: 'Native description',
        },
      ]);
    },
  });

  const rows = await plugins.list(ctx);
  const claude = rows.filter((row) => row.runtimeId === 'claude');
  assert.deepEqual(claude.map((row) => row.scope).sort(), ['global', 'project']);
  const global = claude.find((row) => row.scope === 'global');
  assert.equal(global.agents.find((entry) => entry.id === 'claude').enabled, true);
  assert.equal(global.removable, true);
  assert.deepEqual(
    global.bundledSkills.map((skill) => skill.name),
    ['review'],
  );
  assert.deepEqual(
    global.components.find((item) => item.type === 'commands'),
    { type: 'commands', name: 'review.md' },
  );
  assert.equal(
    rows.some((row) => row.name === 'stale-cache-entry'),
    false,
  );
});

test('Claude object inventory retains the native selector when entries omit a name', async (t) => {
  const base = fixture(t);
  const ctx = context(
    { home: base.home, projectPath: null },
    {
      run: async (bin) =>
        bin === 'claude'
          ? json({
              installedPlugins: {
                'fixture@market': [{ scope: 'user', enabled: false, version: '2.0.0' }],
              },
            })
          : json([]),
    },
  );
  ctx.agents = [{ id: 'claude', label: 'Claude' }];
  const row = (await plugins.list(ctx)).find((item) => item.runtimeId === 'claude');
  assert.equal(row.selector, 'fixture@market');
  assert.equal(row.name, 'fixture');
  assert.equal(row.agents[0].enabled, false);
});

test('Codex plugin toggles use app-server user config and refuse mismatched project-effective state', async (t) => {
  const base = fixture(t);
  const ctx = context(base, {
    run: async (bin, argv, options, calls) => {
      calls.push({ bin, argv, cwd: options.cwd });
      const projectCwd = options.cwd === base.projectPath;
      return json({
        installed: [
          {
            pluginId: 'review@fixture-marketplace',
            name: 'Review',
            installed: true,
            enabled: projectCwd ? false : true,
            policy: {},
          },
        ],
        available: [],
      });
    },
  });
  const rows = await plugins.list(ctx);
  const row = rows.find((item) => item.runtimeId === 'codex');
  assert.equal(row.agents.find((entry) => entry.id === 'codex').enabled, false);
  assert.equal(row.agents.find((entry) => entry.id === 'codex').toggle, false);
  await assert.rejects(
    plugins.setEnabled(ctx, { id: row.id, agent: 'codex', enabled: true }),
    /different project-effective state/,
  );
  assert.equal(
    ctx.calls.some((call) => call.method === 'config/value/write'),
    false,
  );

  const globalCtx = context(
    { home: base.home, projectPath: null },
    {
      run: async () =>
        json({
          installed: [
            {
              pluginId: 'review@fixture-marketplace',
              name: 'Review',
              installed: true,
              enabled: true,
            },
          ],
          available: [],
        }),
      rpc: async () => ({ status: 'ok' }),
    },
  );
  const globalRow = (await plugins.list(globalCtx)).find((item) => item.runtimeId === 'codex');
  const result = await plugins.setEnabled(globalCtx, {
    id: globalRow.id,
    agent: 'codex',
    enabled: false,
  });
  assert.deepEqual(result, { ok: true });
  const write = globalCtx.calls.find((call) => call.method === 'config/value/write');
  assert.equal(write.params.keyPath, 'plugins."review@fixture-marketplace".enabled');
  assert.equal(write.params.value, false);
  assert.equal(write.params.mergeStrategy, 'upsert');

  const overridden = context(
    { home: base.home, projectPath: null },
    {
      run: async () =>
        json({
          installed: [
            {
              pluginId: 'review@fixture-marketplace',
              name: 'Review',
              installed: true,
              enabled: true,
            },
          ],
          available: [],
        }),
      rpc: async () => ({
        status: 'okOverridden',
        overriddenMetadata: { message: 'Managed policy wins' },
      }),
    },
  );
  const overriddenRow = (await plugins.list(overridden)).find((item) => item.runtimeId === 'codex');
  await assert.rejects(
    plugins.setEnabled(overridden, { id: overriddenRow.id, agent: 'codex', enabled: false }),
    /Managed policy wins/,
  );
});

test('Claude mutations use separate argv, requested scope and keep-data uninstall', async (t) => {
  const base = fixture(t);
  let present = true;
  const ctx = context(base, {
    run: async (bin, argv, options, calls) => {
      calls.push({ bin, argv, cwd: options.cwd });
      if (bin !== 'claude') return json([]);
      if (argv[0] === 'plugin' && argv[1] === 'list' && argv.includes('--available'))
        return json({
          available: [{ pluginId: 'fixture@market', name: 'Fixture', installed: false }],
        });
      if (argv[0] === 'plugin' && argv[1] === 'list')
        return json(
          present
            ? [
                {
                  pluginId: 'fixture@market',
                  name: 'Fixture',
                  installed: true,
                  enabled: true,
                  scope: 'project',
                },
              ]
            : [],
        );
      if (argv[1] === 'uninstall') present = false;
      if (argv[1] === 'install') present = true;
      return { stdout: 'ok', stderr: '' };
    },
  });
  const preview = await plugins.preview(ctx, {
    agent: 'claude',
    scope: 'project',
    source: 'fixture@market',
  });
  assert.equal(preview.items[0].selector, 'fixture@market');
  await plugins.install(ctx, { agent: 'claude', scope: 'project', source: 'fixture@market' });
  assert.deepEqual(ctx.calls.find((call) => call.argv[1] === 'install').argv, [
    'plugin',
    'install',
    'fixture@market',
    '--scope',
    'project',
  ]);
  const row = (await plugins.list(ctx)).find((item) => item.runtimeId === 'claude');
  await plugins.setEnabled(ctx, { id: row.id, agent: 'claude', enabled: false });
  assert.deepEqual(ctx.calls.find((call) => call.argv[1] === 'disable').argv, [
    'plugin',
    'disable',
    'fixture@market',
    '--scope',
    'project',
  ]);
  await plugins.remove(ctx, { id: row.id, agent: 'claude' });
  assert.deepEqual(ctx.calls.find((call) => call.argv[1] === 'uninstall').argv, [
    'plugin',
    'uninstall',
    'fixture@market',
    '--scope',
    'project',
    '--keep-data',
  ]);
  assert.equal(
    (await plugins.list(ctx)).some((item) => item.runtimeId === 'claude'),
    false,
  );
});

test('malicious selectors, IDs, scopes and policy-managed plugins cannot be mutated', async (t) => {
  const base = fixture(t);
  const ctx = context(base, {
    run: async (bin, argv, options, calls) => {
      calls.push({ bin, argv, cwd: options.cwd });
      return json([
        {
          pluginId: 'locked@market',
          name: 'Locked',
          installed: true,
          enabled: true,
          scope: 'user',
          required: true,
          policy: { managed: true },
        },
      ]);
    },
  });
  await assert.rejects(
    plugins.preview(ctx, { agent: 'claude', scope: 'global', source: '--help' }),
    /cannot start with an option/,
  );
  await assert.rejects(
    plugins.preview(ctx, { agent: 'claude', scope: 'unknown', source: 'fixture@market' }),
    /global or project/,
  );
  await assert.rejects(
    plugins.remove(ctx, { id: '../../etc/passwd', agent: 'claude' }),
    /selection/,
  );
  const row = (await plugins.list(ctx)).find((item) => item.runtimeId === 'claude');
  assert.equal(row.removable, false);
  assert.equal(row.required, true);
  assert.equal(row.agents.find((entry) => entry.id === 'claude').toggle, false);
  await assert.rejects(
    plugins.remove(ctx, { id: row.id, agent: 'claude' }),
    /managed by runtime policy/,
  );
  await assert.rejects(
    plugins.setEnabled(ctx, { id: row.id, agent: 'claude', enabled: false }),
    /managed by runtime policy/,
  );
});

test('native errors propagate and Grok trust is never implied', async (t) => {
  const base = fixture(t);
  const ctx = context(base, {
    run: async (bin, argv, options, calls) => {
      calls.push({ bin, argv, cwd: options.cwd });
      if (argv[0] === 'plugin' && argv[1] === 'list' && argv.includes('--available'))
        return json({ available: [] });
      if (argv[0] === 'plugin' && argv[1] === 'list')
        return json([
          {
            pluginId: 'fixture@market',
            name: 'Fixture',
            installed: true,
            enabled: true,
            scope: 'user',
          },
        ]);
      if (argv[1] === 'install') throw new Error('native install failed');
      return { stdout: '', stderr: '' };
    },
  });
  await assert.rejects(
    plugins.install(ctx, { agent: 'grok', scope: 'global', source: 'fixture@market' }),
    /explicit plugin trust/,
  );
  await assert.rejects(
    plugins.preview(ctx, { agent: 'grok', scope: 'project', source: 'fixture@market' }),
    /user-scoped; project installation is not supported/,
  );
  await assert.rejects(
    plugins.install(ctx, { agent: 'grok', scope: 'project', source: 'fixture@market', trust: true }),
    /user-scoped; project installation is not supported/,
  );
  await assert.rejects(
    plugins.install(ctx, { agent: 'grok', scope: 'global', source: 'fixture@market', trust: true }),
    /native install failed/,
  );
  const install = ctx.calls.find((call) => call.argv[1] === 'install');
  assert.deepEqual(install.argv, ['plugin', 'install', 'fixture@market', '--trust']);
  const direct = await plugins.preview(ctx, {
    agent: 'grok', scope: 'global', source: 'owner/repo@main#plugins/review',
  });
  assert.equal(direct.items[0].name, 'repo');
  assert.equal(direct.items[0].components.metadataAvailable, false);
  const https = await plugins.preview(ctx, {
    agent: 'grok', scope: 'global', source: 'https://github.com/owner/repo.git#v1.2.0',
  });
  assert.equal(https.items[0].name, 'repo');
  const local = await plugins.preview(ctx, {
    agent: 'grok', scope: 'global', source: path.join(base.home, 'local-plugin'),
  });
  assert.equal(local.items[0].name, 'local-plugin');
  await assert.rejects(plugins.preview(ctx, {
    agent: 'grok', scope: 'global', source: 'https://user:password@example.com/plugin.git',
  }), /valid native plugin selector/);
  await assert.rejects(
    plugins.preview(ctx, { agent: 'grok', scope: 'global', source: 'user/4e1f905a/fixture' }),
    /inventory ID/,
  );
  await plugins.install(ctx, {
    agent: 'grok', scope: 'global', source: 'owner/repo@main#plugins/review', trust: true,
  }).catch((error) => assert.equal(error.message, 'native install failed'));
  assert.deepEqual(ctx.calls.find((call) => call.argv[1] === 'install' && call.argv[2].startsWith('owner/')).argv,
    ['plugin', 'install', 'owner/repo@main#plugins/review', '--trust']);
  assert.equal(
    ctx.calls.some((call) => call.argv[1] === 'install' && call.cwd === base.projectPath),
    false,
  );
});

test('Droid preserves documented scoped and pinned plugin IDs in inventory and native actions', async (t) => {
  const base = fixture(t);
  const selectors = [
    '@scope/plugin@marketplace',
    'code-standards@plugins@v1.2.0',
    'code-standards@plugins@deadbeef',
  ];
  const ctx = context(base, {
    run: async (bin, argv, options, calls) => {
      calls.push({ bin, argv, cwd: options.cwd });
      if (bin === 'droid' && argv[1] === 'list')
        return json(argv[3] === 'project'
          ? selectors.map((pluginId) => ({ pluginId, name: pluginId, installed: true }))
          : []);
      return { stdout: '', stderr: '' };
    },
  });
  for (const selector of selectors) {
    await plugins.install(ctx, { agent: 'droid', scope: 'project', source: selector });
    assert.deepEqual(
      ctx.calls.filter((call) => call.bin === 'droid' && call.argv[1] === 'install').at(-1).argv,
      ['plugin', 'install', selector, '--scope', 'project'],
    );
    const row = (await plugins.list(ctx)).find(
      (item) => item.runtimeId === 'droid' && item.selector === selector,
    );
    assert.ok(row, `inventory retains ${selector}`);
    await plugins.remove(ctx, { id: row.id, agent: 'droid' });
    assert.deepEqual(
      ctx.calls.filter((call) => call.bin === 'droid' && call.argv[1] === 'uninstall').at(-1).argv,
      ['plugin', 'uninstall', selector, '--scope', 'project'],
    );
  }
});

test('Droid toggle edits only its native enabledPlugins value and preserves JSONC', async (t) => {
  const base = fixture(t);
  const settings = path.join(base.home, '.factory', 'settings.json');
  fs.mkdirSync(path.dirname(settings), { recursive: true });
  fs.writeFileSync(
    settings,
    '{\n  // keep this\n  "token": "fixture-only",\n  "enabledPlugins": { "fixture@market": true }\n}\n',
  );
  const ctx = context(base, {
    run: async (bin, argv, options, calls) => {
      calls.push({ bin, argv, cwd: options.cwd });
      return json([
        { pluginId: 'fixture@market', name: 'Fixture', installed: true, enabled: true },
      ]);
    },
  });
  const row = (await plugins.list(ctx)).find((item) => item.runtimeId === 'droid');
  assert.equal(row.scope, 'global');
  await plugins.setEnabled(ctx, { id: row.id, agent: 'droid', enabled: false });
  const saved = fs.readFileSync(settings, 'utf8');
  assert.match(saved, /keep this/);
  assert.equal(readJson(settings).token, 'fixture-only');
  assert.equal(readJson(settings).enabledPlugins['fixture@market'], false);
});

test('Droid local overrides are effective and toggles update the winning settings file', async (t) => {
  const base = fixture(t);
  const settings = path.join(base.home, '.factory', 'settings.json');
  const local = path.join(base.home, '.factory', 'settings.local.json');
  fs.mkdirSync(path.dirname(settings), { recursive: true });
  fs.writeFileSync(settings, '{"token":"fixture","enabledPlugins":{"fixture@market":true}}\n');
  fs.writeFileSync(local, '{\n  // private override\n  "enabledPlugins": { "fixture@market": false }\n}\n');
  const ctx = context(base, {
    run: async () => json([{ pluginId: 'fixture@market', installed: true, enabled: true }]),
  });
  const row = (await plugins.list(ctx)).find((item) => item.runtimeId === 'droid');
  assert.equal(row.agents.find((entry) => entry.id === 'droid').enabled, false);
  await plugins.setEnabled(ctx, { id: row.id, agent: 'droid', enabled: true });
  assert.equal(readJson(local).enabledPlugins['fixture@market'], true);
  assert.equal(readJson(settings).enabledPlugins['fixture@market'], true);
  assert.match(fs.readFileSync(local, 'utf8'), /private override/);
});

test('Droid project overrides show the effective state and block shadowed user toggles', async (t) => {
  const base = fixture(t);
  const settings = path.join(base.home, '.factory', 'settings.json');
  const projectLocal = path.join(base.projectPath, '.factory', 'settings.local.json');
  fs.mkdirSync(path.dirname(settings), { recursive: true });
  fs.mkdirSync(path.dirname(projectLocal), { recursive: true });
  fs.writeFileSync(settings, '{"enabledPlugins":{"fixture@market":true}}\n');
  fs.writeFileSync(projectLocal, '{"enabledPlugins":{"fixture@market":false}}\n');
  const ctx = context(base, {
    run: async (bin, argv) => argv.includes('--scope') && argv.includes('user')
      ? json([{ pluginId: 'fixture@market', installed: true, enabled: true }])
      : json([]),
  });
  const row = (await plugins.list(ctx)).find((item) => item.runtimeId === 'droid');
  const droid = row.agents.find((entry) => entry.id === 'droid');
  assert.equal(row.scope, 'global');
  assert.equal(droid.enabled, false);
  assert.equal(droid.toggle, false);
  await assert.rejects(
    plugins.setEnabled(ctx, { id: row.id, agent: 'droid', enabled: true }),
    /project Droid setting overrides/,
  );
  assert.equal(readJson(settings).enabledPlugins['fixture@market'], true);
});

test('Droid malformed plugin settings leave state unknown and are never overwritten', async (t) => {
  const base = fixture(t);
  const settings = path.join(base.home, '.factory', 'settings.json');
  const local = path.join(base.home, '.factory', 'settings.local.json');
  fs.mkdirSync(path.dirname(settings), { recursive: true });
  fs.writeFileSync(settings, '{"enabledPlugins":{"fixture@market":true}}\n');
  fs.writeFileSync(local, '{ broken json');
  const ctx = context({ ...base, projectPath: null }, {
    run: async () => json([{ pluginId: 'fixture@market', installed: true, enabled: true }]),
  });
  const row = (await plugins.list(ctx)).find((item) => item.runtimeId === 'droid');
  const droid = row.agents.find((entry) => entry.id === 'droid');
  assert.equal(droid.enabled, null);
  assert.equal(droid.toggle, false);
  assert.match(ctx.warnings.join(' '), /settings.local.json/);
  await assert.rejects(
    plugins.setEnabled(ctx, { id: row.id, agent: 'droid', enabled: false }),
    /settings are invalid/,
  );
  assert.equal(fs.readFileSync(settings, 'utf8'), '{"enabledPlugins":{"fixture@market":true}}\n');
  assert.equal(fs.readFileSync(local, 'utf8'), '{ broken json');
});

test('OpenCode registration can be removed, but its unsupported toggle is honest', async (t) => {
  const base = fixture(t);
  const config = path.join(base.projectPath, 'opencode.json');
  fs.writeFileSync(
    config,
    '{\n  // preserve config comment\n  "model": "fixture-model",\n  "plugin": ["fixture-plugin@1.0.0", "keep-plugin"]\n}\n',
  );
  const ctx = context(base, {
    run: async (bin, argv, options, calls) => {
      calls.push({ bin, argv, cwd: options.cwd });
      return { stdout: '', stderr: '' };
    },
  });
  const row = (await plugins.list(ctx)).find(
    (item) => item.runtimeId === 'opencode' && item.selector === 'fixture-plugin@1.0.0',
  );
  assert.ok(row);
  assert.equal(row.agents.find((entry) => entry.id === 'opencode').toggle, false);
  await assert.rejects(
    plugins.setEnabled(ctx, { id: row.id, agent: 'opencode', enabled: false }),
    /does not provide a supported per-plugin/,
  );
  await plugins.remove(ctx, { id: row.id, agent: 'opencode' });
  assert.match(fs.readFileSync(config, 'utf8'), /preserve config comment/);
  assert.deepEqual(readJson(config).plugin, ['keep-plugin']);
  const scopedPreview = await plugins.preview(ctx, {
    agent: 'opencode',
    scope: 'project',
    source: '@fixture/extension@1.0.0',
  });
  assert.equal(scopedPreview.items[0].name, '@fixture/extension');
});

test('OpenCode honors custom config and plugin directories and treats inline config as read-only', async (t) => {
  const base = fixture(t);
  const customConfig = path.join(base.home, 'runtime.jsonc');
  const customDirectory = path.join(base.home, 'runtime-config');
  fs.mkdirSync(path.join(customDirectory, 'plugins'), { recursive: true });
  fs.writeFileSync(customConfig, '{\n  // custom config\n  "plugin": ["custom-plugin"]\n}\n');
  fs.writeFileSync(path.join(customDirectory, 'opencode.jsonc'), '{"plugin":["directory-plugin"]}\n');
  fs.writeFileSync(path.join(customDirectory, 'plugins', 'local.ts'), 'export default {};\n');
  const ctx = context({
    ...base,
    env: { OPENCODE_CONFIG: customConfig, OPENCODE_CONFIG_DIR: customDirectory },
  }, { run: async () => ({ stdout: '', stderr: '' }) });
  const rows = (await plugins.list(ctx)).filter((item) => item.runtimeId === 'opencode' && item.scope === 'global');
  assert.deepEqual(rows.map((row) => row.selector).sort(), ['custom-plugin', 'directory-plugin', 'local']);
  const row = rows.find((item) => item.selector === 'custom-plugin');
  await plugins.remove(ctx, { id: row.id, agent: 'opencode' });
  assert.match(fs.readFileSync(customConfig, 'utf8'), /custom config/);
  assert.deepEqual(readJson(customConfig).plugin, []);

  const inlineCtx = context({
    ...base,
    env: { OPENCODE_CONFIG_CONTENT: '{"plugin":["inline-plugin"]}' },
  }, { run: async () => ({ stdout: '', stderr: '' }) });
  const similarlyNamedLocal = path.join(base.home, '.config', 'opencode', 'plugins', 'inline-plugin');
  fs.mkdirSync(similarlyNamedLocal, { recursive: true });
  fs.writeFileSync(path.join(similarlyNamedLocal, 'plugin.json'), '{"name":"Unrelated local plugin"}');
  const inlineRow = (await plugins.list(inlineCtx)).find(
    (item) => item.runtimeId === 'opencode' && item.selector === 'inline-plugin',
  );
  assert.ok(inlineRow);
  assert.equal(inlineRow.removable, false);
  assert.equal(inlineRow.description, '');
  assert.equal(inlineRow.path, null);
  assert.match(inlineRow.agents.find((entry) => entry.id === 'opencode').reason, /OPENCODE_CONFIG_CONTENT/);
  await assert.rejects(
    plugins.remove(inlineCtx, { id: inlineRow.id, agent: 'opencode' }),
    /no supported removal action/,
  );
});

test('Codex reads its portable root manifest ahead of runtime compatibility manifests', async (t) => {
  const base = fixture(t);
  const directory = path.join(base.home, '.codex', 'plugins', 'portable');
  fs.mkdirSync(path.join(directory, '.claude-plugin'), { recursive: true });
  fs.mkdirSync(path.join(directory, '.codex-plugin'), { recursive: true });
  fs.writeFileSync(path.join(directory, 'plugin.json'), JSON.stringify({
    name: 'Portable plugin', version: '2.0.0', description: 'Root manifest',
  }));
  fs.writeFileSync(path.join(directory, '.claude-plugin', 'plugin.json'), JSON.stringify({
    name: 'Claude view', description: 'Claude compatibility metadata',
  }));
  fs.writeFileSync(path.join(directory, '.codex-plugin', 'plugin.json'), JSON.stringify({
    name: 'Old Codex view', description: 'Legacy Codex compatibility metadata',
  }));
  const ctx = context({ ...base, projectPath: null }, {
    run: async (bin) => bin === 'codex'
      ? json({ installed: [{ pluginId: 'portable@fixture', installPath: directory }] })
      : json([]),
  });
  const row = (await plugins.list(ctx)).find((item) => item.runtimeId === 'codex');
  assert.equal(row.name, 'Portable plugin');
  assert.equal(row.description, 'Root manifest');
  assert.equal(row.version, '2.0.0');
});

test('Grok inspect inventory keeps scoped identity and treats its trust flag as unknown enablement', async (t) => {
  const base = fixture(t);
  const installedRepo = path.join(base.home, '.grok', 'installed-plugins', 'review-a1b2c3d4');
  const userPlugin = path.join(installedRepo, 'review');
  const projectPlugin = path.join(base.projectPath, '.grok', 'plugins', 'project-tool');
  const shadowedProjectPlugin = path.join(base.projectPath, '.grok', 'plugins', 'review');
  for (const directory of [userPlugin, projectPlugin, shadowedProjectPlugin]) {
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(path.join(directory, 'plugin.json'), JSON.stringify({ name: path.basename(directory) }));
  }
  const bundledSkill = path.join(userPlugin, 'skills', 'review');
  fs.mkdirSync(bundledSkill, { recursive: true });
  fs.writeFileSync(
    path.join(bundledSkill, 'SKILL.md'),
    '---\nname: review\ndescription: Reviews a change\n---\n\n# Review\n',
  );
  const inspectPlugins = [
    { name: 'review', scope: 'user', path: userPlugin, enabled: true },
    { name: 'project-tool', scope: 'project', path: projectPlugin, enabled: false },
    { name: 'review', scope: 'project', path: shadowedProjectPlugin, enabled: false },
  ];
  const ctx = context(base, {
    run: async (bin, argv, options, calls) => {
      calls.push({ bin, argv, cwd: options.cwd });
      if (bin !== 'grok') return json([]);
      if (argv[0] === 'inspect')
        return json({ plugins: options.cwd === base.projectPath
          ? inspectPlugins.filter((plugin) => plugin.scope === 'project')
          : [inspectPlugins[0]] });
      if (argv[0] === 'plugin' && argv[1] === 'list')
        return json([{
          status: 'installed',
          name: 'review',
          repo_key: 'review-a1b2c3d4',
          version: '1.0.0',
          path: installedRepo,
          source: 'https://example.test/review.git',
          marketplace: null,
        }]);
      return { stdout: '', stderr: '' };
    },
  });
  const rows = (await plugins.list(ctx)).filter((item) => item.runtimeId === 'grok');
  assert.equal(rows.length, 3);
  const review = rows.find((row) => row.name === 'review' && row.scope === 'global');
  const project = rows.find((row) => row.name === 'project-tool');
  const hash = crypto.createHash('sha256').update(fs.realpathSync(userPlugin)).digest('hex').slice(0, 8);
  assert.equal(review.pluginId, `user/${hash}/review`);
  assert.equal(review.selector, review.pluginId);
  assert.equal(review.agents.find((item) => item.id === 'grok').enabled, null);
  assert.equal(review.agents.find((item) => item.id === 'grok').toggle, false);
  assert.equal(review.removable, true);
  assert.equal(review.projectOverride, true);
  assert.deepEqual(review.bundledSkills.map((skill) => skill.name), ['review']);
  const projectHash = crypto.createHash('sha256').update(fs.realpathSync(projectPlugin)).digest('hex').slice(0, 8);
  assert.equal(project.pluginId, `project/${projectHash}/project-tool`);
  assert.equal(project.selector, project.pluginId);
  assert.equal(project.agents.find((item) => item.id === 'grok').enabled, null);
  assert.equal(project.agents.find((item) => item.id === 'grok').toggle, false);
  assert.equal(project.removable, false);
  await assert.rejects(plugins.setEnabled(ctx, { id: review.id, agent: 'grok', enabled: false }), /inspect reports plugin trust/);
  await assert.rejects(plugins.remove(ctx, { id: project.id, agent: 'grok' }), /does not expose native uninstall/);
  await plugins.remove(ctx, { id: review.id, agent: 'grok' });
  assert.deepEqual(ctx.calls.find((call) => call.argv[1] === 'uninstall').argv,
    ['plugin', 'uninstall', 'review', '--confirm']);
});

test('Grok refuses selective removal when native name/repository resolution is ambiguous', async (t) => {
  const base = fixture(t);
  const installedRepo = path.join(base.home, '.grok', 'installed-plugins', 'review-a1b2c3d4');
  const userPlugin = path.join(installedRepo, 'review');
  const siblingPlugin = path.join(installedRepo, 'review-tools');
  for (const directory of [userPlugin, siblingPlugin]) fs.mkdirSync(directory, { recursive: true });
  const ctx = context({ ...base, projectPath: null }, {
    run: async (bin, argv, options, calls) => {
      calls.push({ bin, argv, cwd: options.cwd });
      if (bin !== 'grok') return json([]);
      if (argv[0] === 'inspect')
        return json({ plugins: [{ name: 'review', scope: 'user', path: userPlugin, enabled: true }] });
      if (argv[0] === 'plugin' && argv[1] === 'list')
        return json([
          { status: 'installed', name: 'review', repo_key: 'review-a1b2c3d4', path: installedRepo },
          { status: 'installed', name: 'review-tools', repo_key: 'review-a1b2c3d4', path: installedRepo },
        ]);
      return { stdout: '', stderr: '' };
    },
  });
  const row = (await plugins.list(ctx)).find((item) => item.runtimeId === 'grok');
  assert.equal(row.removable, false);
  await assert.rejects(plugins.remove(ctx, { id: row.id, agent: 'grok' }), /removes every plugin/);
  assert.equal(ctx.calls.some((call) => call.argv[1] === 'uninstall'), false);
});

test('Antigravity empty inventory output does not turn stale folders into plugins', async (t) => {
  const base = fixture(t);
  const stale = path.join(base.home, '.gemini', 'antigravity-cli', 'plugins', 'stale');
  fs.mkdirSync(stale, { recursive: true });
  fs.writeFileSync(path.join(stale, 'plugin.json'), '{"name":"stale"}');
  const ctx = context(base, {
    run: async (bin, argv, options, calls) => {
      calls.push({ bin, argv, cwd: options.cwd });
      return bin === 'agy' ? { stdout: 'No imported plugins.\n', stderr: '' } : json([]);
    },
  });
  const rows = await plugins.list(ctx);
  assert.equal(
    rows.some((row) => row.runtimeId === 'antigravity'),
    false,
  );
});

test('Antigravity text inventory distinguishes disabled plugins and reads their staged skills', async (t) => {
  const base = fixture(t);
  const directory = path.join(base.home, '.gemini', 'antigravity-cli', 'plugins', 'review-kit');
  fs.mkdirSync(path.join(directory, 'skills', 'review'), { recursive: true });
  fs.writeFileSync(
    path.join(directory, 'plugin.json'),
    JSON.stringify({ name: 'review-kit', description: 'Reviews changes' }),
  );
  fs.writeFileSync(
    path.join(directory, 'skills', 'review', 'SKILL.md'),
    '---\nname: review\ndescription: Review a patch\n---\n\n# Review\n',
  );
  const ctx = context(base, {
    run: async (bin, argv, options, calls) => {
      calls.push({ bin, argv, cwd: options.cwd });
      return bin === 'agy'
        ? { stdout: '[disabled] review-kit Reviews changes\n', stderr: '' }
        : json([]);
    },
  });
  const row = (await plugins.list(ctx)).find((item) => item.runtimeId === 'antigravity');
  assert.equal(row.agents.find((entry) => entry.id === 'antigravity').enabled, false);
  assert.equal(row.agents.find((entry) => entry.id === 'antigravity').toggle, true);
  assert.deepEqual(
    row.bundledSkills.map((skill) => skill.name),
    ['review'],
  );
});
