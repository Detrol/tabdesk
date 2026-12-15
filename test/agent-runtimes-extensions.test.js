const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { describe, it } = require('node:test');
const { createAgentRuntimes } = require('../runtimes');
const { createExtensions } = require('../extensions');

const tempDirs = [];

function makeTempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeExecutable(dir, name) {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  fs.writeFileSync(file, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  return file;
}

function createHarness({ bins = [], env = {} } = {}) {
  const root = makeTempDir('tabdesk-ext-rt-');
  const homeDir = path.join(root, 'home');
  const binDir = path.join(root, 'bin');
  const projectDir = path.join(root, 'projects', 'demo');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(projectDir, { recursive: true });
  for (const bin of bins) makeExecutable(binDir, bin);
  const runtimes = createAgentRuntimes({
    homeDir,
    env: { PATH: binDir, ...env },
    isValidProject: (p) => p === projectDir,
  });
  return { root, homeDir, binDir, projectDir, runtimes, bridge: runtimes.rendererBridge() };
}

describe('AgentRuntimes — declarative extensions facets and descriptors', () => {
  it('declares skills, plugins, scopes, drivers, and pluginTrust across all nine runtimes', (t) => {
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
    t.after(() => {
      h.runtimes.dispose();
      fs.rmSync(h.root, { recursive: true, force: true });
    });

    const snapshot = h.bridge.bootSnapshot();
    const byId = new Map(snapshot.catalog.map((d) => [d.id, d]));

    // Minimal runtimes declare no extensions facet
    for (const id of ['aider', 'cursor']) {
      const desc = byId.get(id);
      assert.equal(desc.capabilities.skills, false, `${id} should not claim skills`);
      assert.equal(desc.capabilities.plugins, false, `${id} should not claim plugins`);
      assert.equal(desc.capabilities.pluginTrust, false, `${id} should not claim pluginTrust`);
      assert.equal(desc.extensions, null, `${id} should expose null extensions descriptor`);
    }

    // Kimi declares skills but no noninteractive plugin manager
    const kimi = byId.get('kimi');
    assert.equal(kimi.capabilities.skills, true);
    assert.equal(kimi.capabilities.plugins, false);
    assert.equal(kimi.capabilities.pluginTrust, false);
    assert.deepEqual(kimi.extensions.skills.scopes, ['global', 'project']);
    assert.equal(kimi.extensions.plugins, null);

    // Grok declares pluginTrust and user-only plugin install scopes
    const grok = byId.get('grok');
    assert.equal(grok.capabilities.skills, true);
    assert.equal(grok.capabilities.plugins, true);
    assert.equal(grok.capabilities.pluginTrust, true);
    assert.deepEqual(grok.extensions.plugins.scopes, ['global', 'project']);
    assert.deepEqual(grok.extensions.plugins.installScopes, ['global']);
    assert.equal(grok.extensions.plugins.requiresTrust, true);

    // Codex declares global-only skills root, codexRpc plugin driver, and global-only plugin scope
    const codex = byId.get('codex');
    assert.equal(codex.capabilities.skills, true);
    assert.equal(codex.capabilities.plugins, true);
    assert.equal(codex.capabilities.pluginTrust, false);
    assert.deepEqual(codex.extensions.skills.scopes, ['global']);
    assert.equal(codex.extensions.skills.nativeToggle, true);
    assert.equal(codex.extensions.plugins.driver, 'codexRpc');
    assert.deepEqual(codex.extensions.plugins.scopes, ['global']);
    assert.deepEqual(codex.extensions.plugins.installScopes, ['global']);

    // Claude, Antigravity, OpenCode, Droid
    assert.deepEqual(byId.get('claude').extensions.skills.scopes, ['global', 'project']);
    assert.deepEqual(byId.get('claude').extensions.plugins.scopes, ['global', 'project']);
    assert.equal(byId.get('claude').extensions.skills.nativeToggle, true);
    assert.deepEqual(byId.get('antigravity').extensions.plugins.scopes, ['global']);
    assert.equal(byId.get('opencode').extensions.plugins.toggleSupported, false);
    assert.equal(byId.get('droid').extensions.skills.nativeToggle, true);
    assert.equal(byId.get('droid').extensions.plugins.toggleSupported, true);

    // extensionContext().drivers includes only the 7 extension-capable runtimes (never aider/cursor)
    assert.equal(h.runtimes.extensionDrivers, undefined);
    const drivers = h.runtimes.extensionContext().drivers;
    assert.deepEqual(
      drivers.map((d) => d.id),
      ['claude', 'codex', 'antigravity', 'opencode', 'kimi', 'grok', 'droid'],
    );
    assert.ok(drivers.find((d) => d.id === 'kimi').pluginUnavailableWarning);
  });

  it('resolves env-overridden runtime homes and skill/plugin roots through extensionContext', (t) => {
    const customRoot = makeTempDir('tabdesk-ext-env-');
    const customClaude = path.join(customRoot, 'claude-cfg');
    const customCodex = path.join(customRoot, 'codex-home');
    const customKimi = path.join(customRoot, 'kimi-home');
    const customGrok = path.join(customRoot, 'grok-home');
    const customAgy = path.join(customRoot, 'agy-home');
    const customXdg = path.join(customRoot, 'xdg-cfg');
    const customOpenCodeDir = path.join(customRoot, 'oc-dir');

    const h = createHarness({
      bins: ['claude', 'codex', 'agy', 'opencode', 'kimi', 'grok', 'droid'],
      env: {
        CLAUDE_CONFIG_DIR: customClaude,
        CODEX_HOME: customCodex,
        KIMI_CODE_HOME: customKimi,
        GROK_HOME: customGrok,
        AGY_HOME: customAgy,
        XDG_CONFIG_HOME: customXdg,
        OPENCODE_CONFIG_DIR: customOpenCodeDir,
      },
    });
    t.after(() => {
      h.runtimes.dispose();
      fs.rmSync(h.root, { recursive: true, force: true });
      fs.rmSync(customRoot, { recursive: true, force: true });
    });

    const extCtx = h.runtimes.extensionContext({ projectPath: h.projectDir });
    assert.equal(extCtx.driverById('claude').skills.globalRoot, path.join(customClaude, 'skills'));
    assert.equal(extCtx.driverById('codex').skills.globalRoot, path.join(customCodex, 'skills'));
    assert.equal(extCtx.driverById('codex').skills.projectRoot(h.projectDir), null);
    assert.equal(extCtx.driverById('kimi').skills.globalRoot, path.join(customKimi, 'skills'));
    assert.equal(extCtx.driverById('grok').skills.globalRoot, path.join(customGrok, 'skills'));
    assert.equal(
      extCtx.driverById('antigravity').skills.globalRoot,
      path.join(customAgy, 'skills'),
    );
    assert.equal(
      extCtx.driverById('opencode').skills.globalRoot,
      path.join(customXdg, 'opencode', 'skills'),
    );
    assert.deepEqual(extCtx.driverById('opencode').plugins.roots('global', h.projectDir), [
      path.join(customOpenCodeDir, 'plugins'),
    ]);
    assert.deepEqual(extCtx.driverById('claude').plugins.roots('global', h.projectDir), [
      path.join(customClaude, 'plugins'),
    ]);
    assert.deepEqual(extCtx.driverById('codex').plugins.roots('global', h.projectDir), [
      path.join(customCodex, 'plugins'),
      path.join(customCodex, 'plugins', 'cache'),
    ]);
    assert.deepEqual(extCtx.driverById('grok').plugins.roots('global', h.projectDir), [
      path.join(customGrok, 'plugins'),
      path.join(customGrok, 'installed-plugins'),
      path.join(h.homeDir, '.claude', 'plugins'),
    ]);
    assert.ok(extCtx.isolatedEnvVars.includes('CODEX_HOME'));
    assert.ok(extCtx.isolatedEnvVars.includes('CLAUDE_CONFIG_DIR'));
    assert.ok(extCtx.isolatedEnvVars.includes('OPENCODE_CONFIG_CONTENT'));
  });
});

function writeSkill(dir, name, body = '# fixture\n') {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'SKILL.md'),
    `---\nname: ${name}\ndescription: ${name} description\n---\n\n${body}`,
  );
  return path.join(dir, 'SKILL.md');
}

describe('createExtensions — AgentRuntimes delegation (Seam 3)', () => {
  it('consumes installed Agent Runtimes with declarative capabilities and excludes minimal runtimes from skill/plugin operations', async (t) => {
    const h = createHarness({
      bins: ['claude', 'grok', 'kimi', 'aider', 'cursor-agent'],
    });
    t.after(() => {
      h.runtimes.dispose();
      fs.rmSync(h.root, { recursive: true, force: true });
    });

    writeSkill(path.join(h.homeDir, '.agents', 'skills', 'shared-skill'), 'shared-skill');
    const ext = createExtensions({
      runtimes: h.runtimes,
      validProject: (p) => p === h.projectDir,
      run: async () => ({ stdout: '[]', stderr: '' }),
      rpc: async () => ({ data: [] }),
    });

    const listed = await ext.list({ projectPath: h.projectDir });
    assert.equal(listed.ok, true);
    assert.deepEqual(
      listed.agents.map((a) => a.id),
      ['claude', 'kimi', 'grok', 'aider', 'cursor'],
    );
    assert.equal(
      listed.agents.some((a) => a.id === 'shell' || a.id === null),
      false,
    );

    // Declarative capabilities exposed on list.agents for renderer consumption
    const grokAgent = listed.agents.find((a) => a.id === 'grok');
    assert.equal(grokAgent.capabilities.pluginTrust, true);
    assert.deepEqual(grokAgent.extensions.plugins.installScopes, ['global']);
    const aiderAgent = listed.agents.find((a) => a.id === 'aider');
    assert.equal(aiderAgent.capabilities.skills, false);
    assert.equal(aiderAgent.capabilities.plugins, false);

    // Minimal runtimes (aider/cursor) do not pollute skill availability rows
    const shared = listed.skills.find((s) => s.name === 'shared-skill');
    assert.ok(shared);
    assert.deepEqual(
      shared.agents.map((a) => a.id),
      ['claude', 'kimi', 'grok'],
    );

    // Kimi emits its declarative plugin unavailable warning
    assert.ok(listed.warnings.some((w) => /Kimi plugins/.test(w)));

    // Minimal runtime rejects skill creation and plugin preview cleanly
    const badSkill = await ext.create({
      kind: 'skill',
      name: 'nope',
      description: 'desc',
      scope: 'global',
      agent: 'aider',
    });
    assert.equal(badSkill.ok, false);
    const badPlugin = await ext.preview({
      kind: 'plugin',
      scope: 'global',
      agent: 'aider',
      source: 'demo',
    });
    assert.equal(badPlugin.ok, false);
  });

  it('honors env-overridden runtime homes and Grok config.toml extra skill paths end-to-end', async (t) => {
    const customRoot = makeTempDir('tabdesk-ext-env-e2e-');
    const customClaude = path.join(customRoot, 'claude-cfg');
    const customGrok = path.join(customRoot, 'grok-home');
    const customKimi = path.join(customRoot, 'kimi-home');
    const extraDir = path.join(customRoot, 'grok-extra-dir');
    const directSkillDir = path.join(customRoot, 'grok-direct-skill');

    writeSkill(path.join(customClaude, 'skills', 'claude-env-skill'), 'claude-env-skill');
    writeSkill(path.join(customKimi, 'skills', 'kimi-env-skill'), 'kimi-env-skill');
    writeSkill(path.join(extraDir, 'extra-from-dir'), 'extra-from-dir');
    const directSkillFile = writeSkill(directSkillDir, 'extra-from-file');

    fs.mkdirSync(customGrok, { recursive: true });
    fs.writeFileSync(
      path.join(customGrok, 'config.toml'),
      `[skills]\npaths = [${JSON.stringify(extraDir)}, ${JSON.stringify(directSkillFile)}]\n`,
    );

    // Bundled plugin inside CLAUDE_CONFIG_DIR
    const pluginDir = path.join(customClaude, 'plugins', 'env-plugin');
    fs.mkdirSync(path.join(pluginDir, '.claude-plugin'), { recursive: true });
    fs.writeFileSync(
      path.join(pluginDir, '.claude-plugin', 'plugin.json'),
      JSON.stringify({
        name: 'EnvPlugin',
        version: '1.2.0',
        description: 'From CLAUDE_CONFIG_DIR',
      }),
    );
    writeSkill(path.join(pluginDir, 'skills', 'bundled-env-skill'), 'bundled-env-skill');

    const h = createHarness({
      bins: ['claude', 'grok', 'kimi'],
      env: {
        CLAUDE_CONFIG_DIR: customClaude,
        GROK_HOME: customGrok,
        KIMI_CODE_HOME: customKimi,
      },
    });
    t.after(() => {
      h.runtimes.dispose();
      fs.rmSync(h.root, { recursive: true, force: true });
      fs.rmSync(customRoot, { recursive: true, force: true });
    });

    const ext = createExtensions({
      runtimes: h.runtimes,
      validProject: (p) => p === h.projectDir,
      run: async (bin, argv) => {
        if (bin === 'claude' && argv[0] === 'plugin' && argv[1] === 'list') {
          return {
            stdout: JSON.stringify([
              {
                pluginId: 'env-plugin@market',
                name: 'EnvPlugin',
                installed: true,
                enabled: true,
                scope: 'user',
                installPath: pluginDir,
              },
            ]),
            stderr: '',
          };
        }
        return { stdout: '[]', stderr: '' };
      },
      rpc: async () => ({ data: [] }),
    });

    const listed = await ext.list({});
    assert.equal(listed.ok, true);
    const skillNames = listed.skills.map((s) => s.name);
    assert.ok(skillNames.includes('claude-env-skill'));
    assert.ok(skillNames.includes('kimi-env-skill'));
    assert.ok(skillNames.includes('extra-from-dir'));
    assert.ok(skillNames.includes('extra-from-file'));
    assert.ok(skillNames.includes('bundled-env-skill'));

    // Grok config-derived extra skills are read-only & non-removable
    const extraSkill = listed.skills.find((s) => s.name === 'extra-from-file');
    assert.equal(extraSkill.editable, false);
    assert.equal(extraSkill.removable, false);

    // Claude skill toggle writes into CLAUDE_CONFIG_DIR/settings.json
    const claudeSkill = listed.skills.find((s) => s.name === 'claude-env-skill');
    const toggled = await ext.setEnabled({
      kind: 'skill',
      id: claudeSkill.id,
      agent: 'claude',
      enabled: false,
    });
    assert.equal(toggled.ok, true);
    const saved = JSON.parse(fs.readFileSync(path.join(customClaude, 'settings.json'), 'utf8'));
    assert.equal(saved.skillOverrides['claude-env-skill'], 'off');

    // Creating a skill for claude lands inside CLAUDE_CONFIG_DIR/skills
    const created = await ext.create({
      kind: 'skill',
      name: 'created-in-env',
      description: 'lives in CLAUDE_CONFIG_DIR',
      scope: 'global',
      agent: 'claude',
    });
    assert.equal(created.ok, true);
    assert.ok(fs.existsSync(path.join(customClaude, 'skills', 'created-in-env', 'SKILL.md')));
  });

  it('creates shared skill links from declared sharedLinkScopes and surfaces malformed Grok config warnings', async (t) => {
    const customRoot = makeTempDir('tabdesk-ext-links-');
    const customClaude = path.join(customRoot, 'claude-cfg');
    const customAgy = path.join(customRoot, 'agy-home');
    const customGrok = path.join(customRoot, 'grok-home');
    fs.mkdirSync(customGrok, { recursive: true });
    fs.writeFileSync(path.join(customGrok, 'config.toml'), '[skills\nbroken = [');

    const h = createHarness({
      bins: ['claude', 'codex', 'agy', 'grok'],
      env: {
        CLAUDE_CONFIG_DIR: customClaude,
        AGY_HOME: customAgy,
        GROK_HOME: customGrok,
      },
    });
    t.after(() => {
      h.runtimes.dispose();
      fs.rmSync(h.root, { recursive: true, force: true });
      fs.rmSync(customRoot, { recursive: true, force: true });
    });

    const rpcCalls = [];
    const ext = createExtensions({
      runtimes: h.runtimes,
      validProject: (p) => p === h.projectDir,
      run: async () => ({ stdout: '[]', stderr: '' }),
      rpc: async (method, params) => {
        rpcCalls.push({ method, params });
        if (method === 'skills/list') return { data: [] };
        return { effectiveEnabled: params.enabled };
      },
    });

    // Global shared skill links into Claude (CLAUDE_CONFIG_DIR) and Antigravity (AGY_HOME)
    const createdGlobal = await ext.create({
      kind: 'skill',
      name: 'shared-global',
      description: 'Global shared skill',
      scope: 'global',
      agent: 'shared',
    });
    assert.equal(createdGlobal.ok, true);
    assert.ok(fs.lstatSync(path.join(customClaude, 'skills', 'shared-global')).isSymbolicLink());
    assert.ok(fs.lstatSync(path.join(customAgy, 'skills', 'shared-global')).isSymbolicLink());

    // Project shared skill links into Claude only (Antigravity reads project .agents/skills natively)
    const createdProject = await ext.create({
      kind: 'skill',
      name: 'shared-project',
      description: 'Project shared skill',
      scope: 'project',
      agent: 'shared',
      projectPath: h.projectDir,
    });
    assert.equal(createdProject.ok, true);
    assert.ok(
      fs.lstatSync(path.join(h.projectDir, '.claude', 'skills', 'shared-project')).isSymbolicLink(),
    );
    assert.equal(
      fs.existsSync(path.join(h.projectDir, '.agent', 'skills', 'shared-project')),
      false,
    );

    // Malformed Grok config.toml emits a non-fatal warning while returning discovered skills
    const listed = await ext.list({ projectPath: h.projectDir });
    assert.equal(listed.ok, true);
    assert.ok(listed.warnings.some((w) => /Grok skill paths were not read/.test(w)));
    assert.ok(listed.skills.some((s) => s.name === 'shared-global'));
    assert.ok(rpcCalls.some((c) => c.method === 'skills/list'));

    // Grok plugin install without trust fails via declarative requiresTrust
    const untrusted = await ext.install({
      kind: 'plugin',
      scope: 'global',
      agent: 'grok',
      source: 'demo@market',
    });
    assert.equal(untrusted.ok, false);
    assert.match(untrusted.error, /explicit plugin trust/);
  });
});

describe('createExtensions — polymorphic custom runtime delegation', () => {
  it('delegates skill native discovery/toggle and plugin list/preview/install/remove/toggle polymorphically to custom runtime definitions', async (t) => {
    const root = makeTempDir('tabdesk-ext-custom-');
    const homeDir = path.join(root, 'home');
    const binDir = path.join(root, 'bin');
    const projectDir = path.join(root, 'projects', 'demo');
    const nativeSkillDir = path.join(homeDir, '.acme', 'native-skills', 'custom-native');
    fs.mkdirSync(nativeSkillDir, { recursive: true });
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(projectDir, { recursive: true });
    fs.writeFileSync(
      path.join(nativeSkillDir, 'SKILL.md'),
      '---\nname: custom-native\ndescription: Custom runtime native skill\n---\n\n# Custom\n',
    );
    makeExecutable(binDir, 'acme-cli');

    const actions = [];
    let skillEnabled = true;
    let pluginEnabled = true;
    const acmeDefinition = {
      id: 'acme',
      label: 'Acme CLI',
      bin: 'acme-cli',
      homeDir: (ctx) => path.join(ctx.homeDir, '.acme'),
      extensions: {
        envVars: ['ACME_HOME'],
        skills: {
          globalRoot: (ctx) => path.join(ctx.homeDir, '.acme', 'skills'),
          projectRoot: null,
          sharedScopes: [],
          sharedLinkScopes: [],
          nativeToggle: true,
          toggleDriver: 'rpc',
          async listNativeSkills() {
            return [
              {
                path: path.join(nativeSkillDir, 'SKILL.md'),
                name: 'custom-native',
                description: 'Custom runtime native skill',
                scope: 'global',
                enabled: skillEnabled,
              },
            ];
          },
          async setSkillEnabled(_ctx, { enabled }) {
            skillEnabled = enabled;
            actions.push(['skill-toggle', enabled]);
          },
        },
        plugins: {
          driver: 'cli',
          scopes: ['global'],
          installScopes: ['global'],
          requiresTrust: false,
          toggleSupported: true,
          installableWithoutCatalogue: true,
          manifestFiles: ['plugin.json'],
          roots: (ctx) => [path.join(ctx.homeDir, '.acme', 'plugins')],
          isSafeInventorySelector: (selector) => /^acme:[a-z0-9-]+$/.test(selector),
          validateSelector: (selector) => {
            if (!/^acme:[a-z0-9-]+$/.test(selector))
              throw new Error('Invalid Acme plugin selector');
            return selector;
          },
          nameFromSelector: (selector) => selector.replace(/^acme:/, ''),
          async list(_ctx, helpers) {
            return [
              helpers.makeRow(
                'global',
                'user',
                {
                  pluginId: 'acme:widget',
                  name: 'widget',
                  enabled: pluginEnabled,
                  installed: true,
                },
                { selector: 'acme:widget', removable: true },
              ),
            ].filter(Boolean);
          },
          async preview(_ctx, _helpers, { selector }) {
            actions.push(['plugin-preview', selector]);
            return {
              ok: true,
              items: [
                {
                  name: selector.replace(/^acme:/, ''),
                  description: 'Acme preview',
                  selector,
                  components: [],
                },
              ],
            };
          },
          async install(_ctx, _helpers, { selector }) {
            actions.push(['plugin-install', selector]);
          },
          async remove(_ctx, _helpers, { row }) {
            actions.push(['plugin-remove', row.selector]);
          },
          async setEnabled(_ctx, _helpers, { row, enabled }) {
            pluginEnabled = enabled;
            actions.push(['plugin-toggle', row.selector, enabled]);
          },
        },
      },
    };

    const runtimes = createAgentRuntimes({
      homeDir,
      env: { PATH: binDir },
      definitions: [acmeDefinition],
      isValidProject: (p) => p === projectDir,
    });
    t.after(() => {
      runtimes.dispose();
      fs.rmSync(root, { recursive: true, force: true });
    });

    const ext = createExtensions({ runtimes, validProject: (p) => p === projectDir });
    const listed = await ext.list({ projectPath: projectDir });
    assert.equal(listed.ok, true);
    const skillRow = listed.skills.find((s) => s.name === 'custom-native');
    const pluginRow = listed.plugins.find((p) => p.selector === 'acme:widget');
    assert.ok(skillRow, 'custom runtime native skill should be discovered');
    assert.ok(pluginRow, 'custom runtime plugin should be listed');
    assert.equal(pluginRow.name, 'widget');

    // Toggle custom native skill polymorphically
    const toggledSkill = await ext.setEnabled({
      kind: 'skill',
      id: skillRow.id,
      agent: 'acme',
      enabled: false,
      projectPath: projectDir,
    });
    assert.equal(toggledSkill.ok, true);
    assert.equal(skillEnabled, false);

    // Preview, install, toggle, remove custom plugin polymorphically
    const prev = await ext.preview({
      kind: 'plugin',
      agent: 'acme',
      scope: 'global',
      source: 'acme:gadget',
    });
    assert.equal(prev.ok, true);
    assert.equal(prev.items[0].name, 'gadget');

    const inst = await ext.install({
      kind: 'plugin',
      agent: 'acme',
      scope: 'global',
      source: 'acme:gadget',
    });
    assert.equal(inst.ok, true);

    const toggledPlugin = await ext.setEnabled({
      kind: 'plugin',
      id: pluginRow.id,
      agent: 'acme',
      enabled: false,
    });
    assert.equal(toggledPlugin.ok, true);
    assert.equal(pluginEnabled, false);

    const rem = await ext.remove({ kind: 'plugin', id: pluginRow.id, agent: 'acme' });
    assert.equal(rem.ok, true);

    assert.deepEqual(actions, [
      ['skill-toggle', false],
      ['plugin-preview', 'acme:gadget'],
      ['plugin-install', 'acme:gadget'],
      ['plugin-toggle', 'acme:widget', false],
      ['plugin-remove', 'acme:widget'],
    ]);
  });
});
