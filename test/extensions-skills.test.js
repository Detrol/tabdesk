const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const skills = require('../extensions/skills');
const { readJson } = require('../extensions/common');

const AGENTS = ['codex', 'claude', 'opencode', 'droid', 'kimi', 'grok', 'antigravity'].map((id) => ({ id, label: id }));

function fixture(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'tabdesk-skills-'));
  const home = path.join(base, 'home');
  const projectPath = path.join(base, 'projects', 'repo');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(projectPath, { recursive: true });
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const calls = [];
  const ctx = {
    home, projectPath, agents: AGENTS, warnings: [], env: {},
    run: async (...args) => { calls.push(['run', ...args]); return { stdout: '', stderr: '' }; },
    rpc: async (...args) => { calls.push(['rpc', ...args]); return { data: [] }; },
  };
  return { base, home, projectPath, calls, ctx };
}

function skill(dir, name, body = '# fixture\n') {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: ${name} description\n---\n\n${body}`);
  return path.join(dir, 'SKILL.md');
}

function itemByName(rows, name) {
  return rows.find((row) => row.name === name);
}

test('shared physical skills deduplicate aliases and distinguish disabled from undiscovered', async (t) => {
  const { home, ctx } = fixture(t);
  const shared = path.join(home, '.agents', 'skills', 'shared-one');
  const file = skill(shared, 'shared-one');
  const claudeRoot = path.join(home, '.claude', 'skills');
  fs.mkdirSync(claudeRoot, { recursive: true });
  fs.symlinkSync(shared, path.join(claudeRoot, 'shared-one'), 'dir');
  ctx.rpc = async (method, params) => {
    assert.equal(method, 'skills/list');
    assert.equal(params.forceReload, true);
    return { data: [{ skills: [{ name: 'shared-one', description: 'Codex copy', path: file, scope: 'user', enabled: false }] }] };
  };

  const rows = await skills.list(ctx);
  const row = itemByName(rows, 'shared-one');
  assert.ok(row);
  assert.equal(row.path, shared);
  assert.equal(row.source, 'shared');
  assert.deepEqual(rows.filter((entry) => entry.name === 'shared-one').map((entry) => entry.id), [row.id]);
  assert.equal(row.agents.find((agent) => agent.id === 'codex').enabled, false);
  assert.equal(row.agents.find((agent) => agent.id === 'claude').enabled, true);
  assert.deepEqual(row.agents.find((agent) => agent.id === 'kimi'), {
    id: 'kimi', label: 'kimi', enabled: true, toggle: false,
    reason: 'This runtime has no confirmed per-skill toggle',
  });
});

test('same-name packages stay distinct and project creation targets the selected project root', async (t) => {
  const { home, projectPath, ctx } = fixture(t);
  skill(path.join(home, '.agents', 'skills', 'repeat'), 'repeat');
  skill(path.join(projectPath, '.agents', 'skills', 'repeat'), 'repeat', '# project\n');
  const rows = await skills.list(ctx);
  const repeated = rows.filter((row) => row.name === 'repeat');
  assert.equal(repeated.length, 2);
  assert.notEqual(repeated[0].id, repeated[1].id);
  assert.deepEqual(new Set(repeated.map((row) => row.scope)), new Set(['global', 'project']));

  const created = await skills.create(ctx, { name: 'new-project-skill', description: 'made here', scope: 'project', agent: 'shared' });
  assert.equal(created.ok, true);
  assert.ok(fs.existsSync(path.join(projectPath, '.agents', 'skills', 'new-project-skill', 'SKILL.md')));
  assert.ok(!fs.existsSync(path.join(path.dirname(projectPath), '.agents', 'skills', 'new-project-skill')));
  assert.ok(fs.lstatSync(path.join(projectPath, '.claude', 'skills', 'new-project-skill')).isSymbolicLink());
  assert.equal(created.item.editable, true);
});

test('stale skill ids cannot remove a replacement package at the same path', async (t) => {
  const { home, base, ctx } = fixture(t);
  const directory = path.join(home, '.agents', 'skills', 'replace-me');
  skill(directory, 'replace-me', '# first package\n');
  const selected = itemByName(await skills.list(ctx), 'replace-me');

  const retired = path.join(base, 'retired-skill');
  const replacement = path.join(base, 'replacement-skill');
  fs.renameSync(directory, retired);
  skill(replacement, 'replace-me', '# replacement package\n');
  fs.renameSync(replacement, directory);

  const current = itemByName(await skills.list(ctx), 'replace-me');
  assert.notEqual(current.id, selected.id);
  await assert.rejects(skills.remove(ctx, { id: selected.id, all: true }), /no longer available/);
  assert.match(fs.readFileSync(path.join(directory, 'SKILL.md'), 'utf8'), /replacement package/);
});

test('replacement during the native inventory await invalidates a stale remove selection', async (t) => {
  const { home, base, ctx } = fixture(t);
  const directory = path.join(home, '.agents', 'skills', 'async-replace');
  skill(directory, 'async-replace', '# selected package\n');
  const selected = itemByName(await skills.list(ctx), 'async-replace');
  const retired = path.join(base, 'retired-async-skill');
  const replacement = path.join(base, 'replacement-async-skill');
  ctx.rpc = async () => {
    await new Promise((resolve) => setImmediate(resolve));
    fs.renameSync(directory, retired);
    skill(replacement, 'async-replace', '# replacement during list\n');
    fs.renameSync(replacement, directory);
    return { data: [] };
  };

  await assert.rejects(skills.remove(ctx, { id: selected.id, all: true }), /no longer available/);
  assert.match(fs.readFileSync(path.join(directory, 'SKILL.md'), 'utf8'), /replacement during list/);
});

test('replacement during the name-conflict inventory await invalidates a stale toggle', async (t) => {
  const { home, base, ctx } = fixture(t);
  const directory = path.join(home, '.agents', 'skills', 'toggle-race');
  skill(directory, 'toggle-race', '# selected package\n');
  const selected = itemByName(await skills.list(ctx), 'toggle-race');
  const retired = path.join(base, 'retired-toggle-skill');
  const replacement = path.join(base, 'replacement-toggle-skill');
  let requests = 0;
  ctx.rpc = async () => {
    requests++;
    if (requests === 2) {
      await new Promise((resolve) => setImmediate(resolve));
      fs.renameSync(directory, retired);
      skill(replacement, 'toggle-race', '# replacement during conflict list\n');
      fs.renameSync(replacement, directory);
    }
    return { data: [] };
  };

  await assert.rejects(skills.setEnabled(ctx, { id: selected.id, agent: 'opencode', enabled: false }), /no longer available/);
  assert.ok(!fs.existsSync(path.join(ctx.projectPath, 'opencode.json')));
  assert.match(fs.readFileSync(path.join(directory, 'SKILL.md'), 'utf8'), /replacement during conflict list/);
});

test('local package preview and install preserve package files and mark imports read-only', async (t) => {
  const { home, ctx } = fixture(t);
  const source = path.join(home, 'selected-source');
  skill(path.join(source, 'package-one'), 'package-one', '# full package\n');
  fs.mkdirSync(path.join(source, 'package-one', 'scripts'));
  fs.writeFileSync(path.join(source, 'package-one', 'scripts', 'run.sh'), '#!/bin/sh\necho safe\n', { mode: 0o755 });
  fs.mkdirSync(path.join(source, 'package-one', 'references'));
  fs.writeFileSync(path.join(source, 'package-one', 'references', 'readme.md'), 'asset fixture');

  const preview = await skills.preview(ctx, { source });
  assert.equal(preview.ok, true);
  assert.deepEqual(preview.items.map(({ name }) => name), ['package-one']);
  const installed = await skills.install(ctx, { source, name: 'package-one', scope: 'global', agent: 'shared' });
  const destination = path.join(home, '.agents', 'skills', 'package-one');
  assert.equal(installed.ok, true);
  assert.equal(fs.readFileSync(path.join(destination, 'scripts', 'run.sh'), 'utf8'), '#!/bin/sh\necho safe\n');
  assert.equal(fs.readFileSync(path.join(destination, 'references', 'readme.md'), 'utf8'), 'asset fixture');
  const row = itemByName(await skills.list(ctx), 'package-one');
  assert.equal(row.editable, false);
  assert.equal(row.removable, true);
  assert.equal((await skills.read(ctx, { id: row.id })).ok, true);
  await assert.rejects(skills.write(ctx, { id: row.id, content: fs.readFileSync(path.join(destination, 'SKILL.md'), 'utf8'), revision: 'unused' }), /read-only/);
});

test('unsafe package links and collisions fail before creating a destination', async (t) => {
  const { home, ctx } = fixture(t);
  const source = path.join(home, 'unsafe-source');
  const packagePath = path.join(source, 'unsafe');
  skill(packagePath, 'unsafe');
  fs.symlinkSync(path.join(home, 'outside-secret'), path.join(packagePath, 'escape.txt'));
  fs.writeFileSync(path.join(home, 'outside-secret'), 'not copied');
  await assert.rejects(skills.preview(ctx, { source }), /Absolute symlink is not allowed/);
  await assert.rejects(skills.install(ctx, { source, name: 'unsafe', scope: 'global', agent: 'codex' }), /Absolute symlink is not allowed/);
  assert.ok(!fs.existsSync(path.join(home, '.codex', 'skills', 'unsafe')));

  const existing = path.join(home, '.codex', 'skills', 'taken');
  skill(existing, 'taken');
  await assert.rejects(skills.install(ctx, { source: path.join(home, '.codex', 'skills'), name: 'taken', scope: 'global', agent: 'codex' }), /already exists/);
  assert.equal(fs.readFileSync(path.join(existing, 'SKILL.md'), 'utf8').includes('taken description'), true);
});

test('HTTPS Git preview uses bounded argv and a scrubbed noninteractive environment', async (t) => {
  const { ctx } = fixture(t);
  let command;
  ctx.run = async (bin, args, options) => {
    command = { bin, args, options };
    const checkout = args.at(-1);
    skill(path.join(checkout, 'repo-skill'), 'repo-skill');
    return { stdout: '', stderr: '' };
  };
  const result = await skills.preview(ctx, { source: 'https://example.test/repo.git' });
  assert.equal(result.items[0].name, 'repo-skill');
  assert.equal(command.bin, 'git');
  assert.ok(command.args.includes('--'));
  assert.equal(command.args[command.args.indexOf('--') + 1], 'https://example.test/repo.git');
  assert.ok(command.args.includes('--template=/dev/null'));
  assert.equal(command.options.timeout, 120000);
  assert.equal(command.options.env.GIT_CONFIG_NOSYSTEM, '1');
  assert.equal(command.options.env.GIT_CONFIG_GLOBAL, '/dev/null');
  assert.equal(command.options.env.GIT_CONFIG_COUNT, '0');
  assert.equal(command.options.env.GIT_TERMINAL_PROMPT, '0');
  await assert.rejects(skills.preview(ctx, { source: 'https://user:secret@example.test/repo.git' }), /without credentials/);
});

test('native toggles preserve config and use Codex app-server without supporting guessed toggles', async (t) => {
  const { home, ctx, calls } = fixture(t);
  skill(path.join(home, '.claude', 'skills', 'claude-one'), 'claude-one');
  const sharedFile = skill(path.join(home, '.agents', 'skills', 'shared-two'), 'shared-two');
  fs.writeFileSync(path.join(home, '.claude', 'settings.json'), '{\n// keep comment\n"other": "stay",\n}\n');
  ctx.rpc = async (method, params) => {
    calls.push(['rpc', method, params]);
    if (method === 'skills/list') return { data: [{ skills: [
      { name: 'shared-two', path: sharedFile, scope: 'user', enabled: true },
      { name: 'codex-only', path: skill(path.join(home, '.codex', 'skills', 'codex-only'), 'codex-only'), scope: 'user', enabled: true },
      { name: 'plugin-skill', path: '/fixture/plugin/SKILL.md', scope: 'user', enabled: true, pluginId: 'fixture-plugin' },
    ] }] };
    return { effectiveEnabled: params.enabled };
  };
  const claude = itemByName(await skills.list(ctx), 'claude-one');
  const claudeResult = await skills.setEnabled(ctx, { id: claude.id, agent: 'claude', enabled: false });
  assert.equal(claudeResult.needsNewSession, true);
  assert.match(fs.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8'), /keep comment/);
  assert.equal(readJson(path.join(home, '.claude', 'settings.json')).other, 'stay');

  const codex = itemByName(await skills.list(ctx), 'codex-only');
  assert.equal(codex.agents.find((agent) => agent.id === 'claude').enabled, null);
  const codexResult = await skills.setEnabled(ctx, { id: codex.id, agent: 'codex', enabled: false });
  assert.equal(codexResult.ok, true);
  const write = calls.find((call) => call[0] === 'rpc' && call[1] === 'skills/config/write');
  assert.deepEqual(write[2], { path: path.join(home, '.codex', 'skills', 'codex-only'), enabled: false });

  const shared = itemByName(await skills.list(ctx), 'shared-two');
  await assert.rejects(skills.setEnabled(ctx, { id: shared.id, agent: 'kimi', enabled: false }), /no confirmed per-skill toggle/);
  await assert.rejects(skills.setEnabled(ctx, { id: shared.id, agent: 'grok', enabled: false }), /no confirmed per-skill toggle/);
  assert.equal(shared.agents.find((agent) => agent.id === 'grok').toggle, false);
  const plugin = itemByName(await skills.list(ctx), 'plugin-skill');
  assert.equal(plugin.source, 'plugin');
  assert.equal(plugin.pluginId, 'fixture-plugin');
  assert.equal(plugin.agents.find((agent) => agent.id === 'codex').toggle, false);
});

test('OpenCode and Droid toggles update only their native skill settings', async (t) => {
  const { home, ctx } = fixture(t);
  skill(path.join(home, '.config', 'opencode', 'skills', 'open-one'), 'open-one');
  skill(path.join(home, '.factory', 'skills', 'droid-one'), 'droid-one');
  fs.writeFileSync(path.join(ctx.projectPath, 'opencode.json'), '{\n"model": "fixture",\n"permission": {"edit": "allow", "skill": "ask"}\n}\n');
  fs.mkdirSync(path.join(ctx.projectPath, '.factory'), { recursive: true });
  fs.writeFileSync(path.join(ctx.projectPath, '.factory', 'settings.json'), '{"other":"preserve","disabledSkills":["old"]}\n');

  const open = itemByName(await skills.list(ctx), 'open-one');
  await skills.setEnabled(ctx, { id: open.id, agent: 'opencode', enabled: false });
  const openConfig = readJson(path.join(ctx.projectPath, 'opencode.json'));
  assert.equal(openConfig.model, 'fixture');
  assert.equal(openConfig.permission.edit, 'allow');
  assert.equal(openConfig.permission.skill['*'], 'ask');
  assert.equal(openConfig.permission.skill['open-one'], 'deny');

  const droid = itemByName(await skills.list(ctx), 'droid-one');
  await skills.setEnabled(ctx, { id: droid.id, agent: 'droid', enabled: false });
  assert.deepEqual(readJson(path.join(ctx.projectPath, '.factory', 'settings.json')).disabledSkills, ['old', 'droid-one']);
  await skills.setEnabled(ctx, { id: droid.id, agent: 'droid', enabled: true });
  assert.deepEqual(readJson(path.join(ctx.projectPath, '.factory', 'settings.json')).disabledSkills, ['old']);
});

test('shared root aliases are not linked back into themselves during create or install', async (t) => {
  const { home, ctx } = fixture(t);
  const sharedRoot = path.join(home, '.agents', 'skills');
  fs.mkdirSync(sharedRoot, { recursive: true });
  const claudeRoot = path.join(home, '.claude', 'skills');
  fs.mkdirSync(path.dirname(claudeRoot), { recursive: true });
  fs.symlinkSync(sharedRoot, claudeRoot, 'dir');

  const created = await skills.create(ctx, { name: 'created-through-alias', description: 'fixture', scope: 'global', agent: 'shared' });
  assert.equal(created.ok, true);
  assert.equal(fs.lstatSync(claudeRoot).isSymbolicLink(), true);
  assert.ok(fs.existsSync(path.join(sharedRoot, 'created-through-alias', 'SKILL.md')));

  const source = path.join(home, 'install-source');
  skill(path.join(source, 'installed-through-alias'), 'installed-through-alias');
  const installed = await skills.install(ctx, { source, name: 'installed-through-alias', scope: 'global', agent: 'shared' });
  assert.equal(installed.ok, true);
  assert.ok(fs.existsSync(path.join(sharedRoot, 'installed-through-alias', 'SKILL.md')));
});

test('OpenCode resolves wildcard permissions with the last matching rule', async (t) => {
  const { home, ctx } = fixture(t);
  skill(path.join(home, '.agents', 'skills', 'team-allowed'), 'team-allowed');
  skill(path.join(home, '.agents', 'skills', 'team-denied'), 'team-denied');
  skill(path.join(home, '.agents', 'skills', 'team-last'), 'team-last');
  skill(path.join(home, '.agents', 'skills', 'team-ask'), 'team-ask');
  const rootConfig = path.join(ctx.projectPath, 'opencode.json');
  fs.writeFileSync(rootConfig, '{"permission":{"skill":{"team-*":"deny"}}}\n');
  const nestedConfig = path.join(ctx.projectPath, '.opencode', 'opencode.jsonc');
  fs.mkdirSync(path.dirname(nestedConfig), { recursive: true });
  fs.writeFileSync(nestedConfig, '{\n "permission": { "skill": {\n  "team-*": "deny",\n  "team-allowed": "allow",\n  "team-last": "deny",\n  "*": "allow",\n  "team-denied": "deny",\n  "team-ask": "ask"\n } }\n}\n');

  const rows = await skills.list(ctx);
  assert.equal(itemByName(rows, 'team-allowed').agents.find((agent) => agent.id === 'opencode').enabled, true);
  assert.equal(itemByName(rows, 'team-denied').agents.find((agent) => agent.id === 'opencode').enabled, false);
  assert.equal(itemByName(rows, 'team-last').agents.find((agent) => agent.id === 'opencode').enabled, true);
  assert.equal(itemByName(rows, 'team-ask').agents.find((agent) => agent.id === 'opencode').enabled, true);
  await skills.setEnabled(ctx, { id: itemByName(rows, 'team-denied').id, agent: 'opencode', enabled: true });
  assert.equal(readJson(nestedConfig).permission.skill['team-denied'], 'allow');
  assert.deepEqual(readJson(rootConfig).permission.skill, { 'team-*': 'deny' });
});

test('OpenCode moves an existing exact rule after matching wildcards when enabling a skill', async (t) => {
  const { home, ctx } = fixture(t);
  skill(path.join(home, '.agents', 'skills', 'team-internal'), 'team-internal');
  const configPath = path.join(ctx.projectPath, 'opencode.json');
  fs.writeFileSync(configPath, '{"permission":{"skill":{"team-internal":"allow","team-*":"deny","other-*":"deny"}}}\n');

  const row = itemByName(await skills.list(ctx), 'team-internal');
  assert.equal(row.agents.find((agent) => agent.id === 'opencode').enabled, false);
  await skills.setEnabled(ctx, { id: row.id, agent: 'opencode', enabled: true });

  const rules = readJson(configPath).permission.skill;
  assert.deepEqual(Object.keys(rules), ['team-*', 'other-*', 'team-internal']);
  assert.equal(rules['team-*'], 'deny');
  assert.equal(rules['other-*'], 'deny');
  assert.equal(rules['team-internal'], 'allow');
  const refreshed = itemByName(await skills.list(ctx), 'team-internal');
  assert.equal(refreshed.agents.find((agent) => agent.id === 'opencode').enabled, true);
});

test('inline OpenCode config overrides file permissions and blocks false toggle success', async (t) => {
  const { home, ctx } = fixture(t);
  skill(path.join(home, '.agents', 'skills', 'inline-team-one'), 'inline-team-one');
  const configPath = path.join(ctx.projectPath, 'opencode.json');
  fs.writeFileSync(configPath, '{"permission":{"skill":{"inline-team-one":"allow"}}}\n');
  ctx.env.OPENCODE_CONFIG_CONTENT = '{"permission":{"skill":{"inline-*":"deny"}}}';

  const row = itemByName(await skills.list(ctx), 'inline-team-one');
  const toggle = row.agents.find((agent) => agent.id === 'opencode');
  assert.equal(toggle.enabled, false);
  assert.equal(toggle.toggle, false);
  assert.match(toggle.reason, /OPENCODE_CONFIG_CONTENT/);
  await assert.rejects(skills.setEnabled(ctx, { id: row.id, agent: 'opencode', enabled: true }), /OPENCODE_CONFIG_CONTENT/);
  assert.equal(readJson(configPath).permission.skill['inline-team-one'], 'allow');
});

test('OpenCode reads JSONC and custom config sources and writes to the effective custom directory', async (t) => {
  const { home, ctx } = fixture(t);
  skill(path.join(home, '.agents', 'skills', 'team-custom'), 'team-custom');
  fs.writeFileSync(path.join(ctx.projectPath, 'opencode.json'), '{"permission":{"skill":{"team-custom":"allow"}}}\n');
  const customDirectory = path.join(home, 'custom-opencode');
  fs.mkdirSync(customDirectory);
  const customConfig = path.join(customDirectory, 'opencode.jsonc');
  fs.writeFileSync(customConfig, '{\n // highest priority fixture\n "permission": { "skill": { "team-*": "deny" } },\n}\n');
  ctx.env.OPENCODE_CONFIG_DIR = customDirectory;

  let row = itemByName(await skills.list(ctx), 'team-custom');
  assert.equal(row.agents.find((agent) => agent.id === 'opencode').enabled, false);
  await skills.setEnabled(ctx, { id: row.id, agent: 'opencode', enabled: true });
  assert.equal(readJson(customConfig).permission.skill['team-custom'], 'allow');
  assert.equal(readJson(path.join(ctx.projectPath, 'opencode.json')).permission.skill['team-custom'], 'allow');
});

test('OpenCode reads OPENCODE_CONFIG when project config is absent', async (t) => {
  const { home, ctx } = fixture(t);
  skill(path.join(home, '.agents', 'skills', 'custom-config-one'), 'custom-config-one');
  const customConfig = path.join(home, 'opencode-custom.jsonc');
  fs.writeFileSync(customConfig, '{"permission":{"skill":{"custom-config-one":"deny"}}}\n');
  ctx.env.OPENCODE_CONFIG = customConfig;

  const row = itemByName(await skills.list(ctx), 'custom-config-one');
  assert.equal(row.agents.find((agent) => agent.id === 'opencode').enabled, false);
  await skills.setEnabled(ctx, { id: row.id, agent: 'opencode', enabled: true });
  assert.equal(readJson(path.join(ctx.projectPath, 'opencode.json')).permission.skill['custom-config-one'], 'allow');
  assert.equal(readJson(customConfig).permission.skill['custom-config-one'], 'deny');
});

test('Droid project settings.local.json takes precedence and receives skill toggles', async (t) => {
  const { home, ctx } = fixture(t);
  skill(path.join(ctx.projectPath, '.factory', 'skills', 'local-droid'), 'local-droid');
  const basePath = path.join(ctx.projectPath, '.factory', 'settings.json');
  const localPath = path.join(ctx.projectPath, '.factory', 'settings.local.json');
  fs.writeFileSync(basePath, '{"disabledSkills":["local-droid"],"other":"keep"}\n');
  fs.writeFileSync(localPath, '{"disabledSkills":["local-droid"],"localOnly":true}\n');

  let row = itemByName(await skills.list(ctx), 'local-droid');
  assert.equal(row.agents.find((agent) => agent.id === 'droid').enabled, false);
  await skills.setEnabled(ctx, { id: row.id, agent: 'droid', enabled: true });
  assert.deepEqual(readJson(localPath).disabledSkills, []);
  assert.deepEqual(readJson(basePath).disabledSkills, ['local-droid']);
  assert.equal(readJson(localPath).localOnly, true);
});

test('source previews fail rather than omit packages past their scan limits', async (t) => {
  const { home, ctx } = fixture(t);
  const source = path.join(home, 'wide-source');
  fs.mkdirSync(source);
  for (let index = 0; index <= 2000; index++) fs.mkdirSync(path.join(source, `dir-${String(index).padStart(4, '0')}`));
  skill(path.join(source, 'dir-2000'), 'last-skill');
  await assert.rejects(skills.preview(ctx, { source }), /complete-preview directory limit/);

  const deep = path.join(home, 'deep-source');
  let nested = deep;
  for (let index = 0; index <= 7; index++) nested = path.join(nested, `d${index}`);
  skill(nested, 'deep-skill');
  await assert.rejects(skills.preview(ctx, { source: deep }), /complete-preview limit/);
});

test('agent-only removal detaches a runtime link and whole-package removal uses recoverable trash', async (t) => {
  const { home, ctx } = fixture(t);
  const shared = path.join(home, '.agents', 'skills', 'removable');
  skill(shared, 'removable');
  const alias = path.join(home, '.claude', 'skills', 'removable');
  fs.mkdirSync(path.dirname(alias), { recursive: true });
  fs.symlinkSync(shared, alias, 'dir');
  let row = itemByName(await skills.list(ctx), 'removable');
  const detached = await skills.remove(ctx, { id: row.id, agent: 'claude' });
  assert.equal(detached.detached, true);
  assert.equal(fs.existsSync(alias), false);
  assert.equal(fs.existsSync(path.join(shared, 'SKILL.md')), true);

  row = itemByName(await skills.list(ctx), 'removable');
  const removed = await skills.remove(ctx, { id: row.id, all: true });
  assert.equal(removed.trashed, true);
  assert.equal(fs.existsSync(shared), false);
  assert.equal(fs.existsSync(path.join(removed.recoveredAt, 'SKILL.md')), true);
});

test('unowned existing skills remain editable with revision checks; malformed frontmatter stays read-only', async (t) => {
  const { home, ctx } = fixture(t);
  const editableFile = skill(path.join(home, '.agents', 'skills', 'editable'), 'editable');
  const malformed = path.join(home, '.agents', 'skills', 'malformed');
  fs.mkdirSync(malformed, { recursive: true });
  fs.writeFileSync(path.join(malformed, 'SKILL.md'), 'no frontmatter');
  const rows = await skills.list(ctx);
  const row = itemByName(rows, 'editable');
  assert.equal(row.editable, true);
  const opened = await skills.read(ctx, { id: row.id });
  fs.writeFileSync(editableFile, opened.content + '\nexternal edit');
  await assert.rejects(skills.write(ctx, { id: row.id, content: opened.content, revision: opened.revision }), /changed/);
  const bad = itemByName(rows, 'malformed');
  assert.equal(bad, undefined);
  assert.ok(ctx.warnings.some((warning) => /SKILL.md must start with YAML frontmatter/.test(warning)));
});
