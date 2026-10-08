const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const jsonc = require('jsonc-parser');
const {
  idFor, inside, readText, writeText, readJson, updateJson, readToml,
  runtimeEnv, openCodeConfigDirectory, openCodeConfigSources,
} = require('./common');

const OWNED_FILE = '.tabdesk-skill.json';
const MAX_PACKAGE_BYTES = 20 * 1024 * 1024;
const MAX_PACKAGE_FILES = 1000;
const MAX_SOURCE_DIRECTORIES = 2000;
const MAX_SOURCE_DEPTH = 6;
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/;
const AGENT_ROOTS = {
  codex: { global: (ctx) => path.join(codexHome(ctx), 'skills') },
  claude: { global: (ctx) => path.join(claudeHome(ctx), 'skills'), project: (ctx) => path.join(ctx.projectPath, '.claude', 'skills') },
  opencode: { global: (ctx) => path.join(xdgHome(ctx), 'opencode', 'skills'), project: (ctx) => path.join(ctx.projectPath, '.opencode', 'skills') },
  droid: { global: (ctx) => path.join(path.resolve(ctx.home || os.homedir()), '.factory', 'skills'), project: (ctx) => path.join(ctx.projectPath, '.factory', 'skills') },
  kimi: { global: (ctx) => path.join(kimiHome(ctx), 'skills'), project: (ctx) => path.join(ctx.projectPath, '.kimi-code', 'skills') },
  grok: { global: (ctx) => path.join(grokHome(ctx), 'skills'), project: (ctx) => path.join(ctx.projectPath, '.grok', 'skills') },
  antigravity: { global: (ctx) => path.join(path.resolve(ctx.home || os.homedir()), '.gemini', 'antigravity-cli', 'skills'), project: (ctx) => path.join(ctx.projectPath, '.agent', 'skills') },
};

function useProcessEnv(ctx) {
  return !ctx.home || path.resolve(ctx.home) === path.resolve(os.homedir());
}

function envHome(ctx, key, fallback) {
  const value = useProcessEnv(ctx) ? process.env[key] : null;
  return value && value.trim() ? path.resolve(value.trim()) : fallback;
}

function codexHome(ctx) { return envHome(ctx, 'CODEX_HOME', path.join(ctx.home, '.codex')); }
function claudeHome(ctx) { return envHome(ctx, 'CLAUDE_CONFIG_DIR', path.join(ctx.home, '.claude')); }
function kimiHome(ctx) { return envHome(ctx, 'KIMI_CODE_HOME', path.join(ctx.home, '.kimi-code')); }
function grokHome(ctx) { return envHome(ctx, 'GROK_HOME', path.join(ctx.home, '.grok')); }
function xdgHome(ctx) {
  return envHome(ctx, 'XDG_CONFIG_HOME', path.join(ctx.home, '.config'));
}

function agentInfo(ctx, id) {
  const agent = (ctx.agents || []).find((entry) => entry.id === id);
  return agent && { id, label: agent.label || id };
}

function projectAncestors(projectPath) {
  if (!projectPath) return [];
  const result = [];
  for (let current = path.resolve(projectPath); ; current = path.dirname(current)) {
    result.unshift(current);
    if (path.dirname(current) === current) break;
  }
  return result;
}

function rootDescriptors(ctx) {
  const home = path.resolve(ctx.home || os.homedir());
  const roots = [];
  const add = (rootPath, scope, source, agentIds, options = {}) => {
    const resolved = path.resolve(rootPath);
    const found = roots.find((root) => root.path === resolved && root.scope === scope);
    if (found) {
      found.agentIds = [...new Set([...found.agentIds, ...agentIds])];
      found.readOnly ||= !!options.readOnly;
      found.managed ||= options.managed !== false;
      if (found.source === 'shared' || source === 'shared') found.source = 'shared';
      return;
    }
    roots.push({ path: resolved, scope, source, agentIds: [...new Set(agentIds)],
      readOnly: !!options.readOnly, managed: options.managed !== false, extra: !!options.extra,
      skipNames: options.skipNames || [], skillFile: options.skillFile || null });
  };

  add(path.join(home, '.agents', 'skills'), 'global', 'shared', ['codex', 'opencode', 'droid', 'kimi', 'grok']);
  add(path.join(codexHome(ctx), 'skills'), 'global', 'codex', ['codex'], { skipNames: ['.system'] });
  add(path.join(codexHome(ctx), 'skills', '.system'), 'global', 'system', ['codex'], { readOnly: true });
  add(path.join(claudeHome(ctx), 'skills'), 'global', 'claude', ['claude', 'opencode', 'grok']);
  add(path.join(xdgHome(ctx), 'opencode', 'skills'), 'global', 'opencode', ['opencode']);
  add(path.join(home, '.factory', 'skills'), 'global', 'droid', ['droid']);
  add(path.join(home, '.agent', 'skills'), 'global', 'droid', ['droid']);
  add(path.join(kimiHome(ctx), 'skills'), 'global', 'kimi', ['kimi']);
  add(path.join(grokHome(ctx), 'skills'), 'global', 'grok', ['grok']);
  add(path.join(home, '.gemini', 'antigravity-cli', 'skills'), 'global', 'antigravity', ['antigravity']);

  try {
    const extra = readToml(path.join(grokHome(ctx), 'config.toml'))?.skills?.paths;
    if (Array.isArray(extra)) {
      for (const value of extra) {
        if (typeof value !== 'string' || !value.trim()) continue;
        const expanded = value.replace(/^~(?=$|[\\/])/, home);
        const resolved = path.resolve(expanded);
        const isSkillFile = path.basename(resolved) === 'SKILL.md';
        add(isSkillFile ? path.dirname(resolved) : resolved, 'global', 'grok', ['grok'], {
          managed: false, extra: true, skillFile: isSkillFile ? resolved : null,
        });
      }
    }
  } catch (error) {
    warn(ctx, `Grok skill paths were not read: ${error.message}`);
  }

  for (const base of projectAncestors(ctx.projectPath)) {
    add(path.join(base, '.agents', 'skills'), 'project', 'shared', ['codex', 'opencode', 'droid', 'kimi', 'grok', 'antigravity']);
    add(path.join(base, '.claude', 'skills'), 'project', 'claude', ['claude', 'opencode', 'grok']);
    add(path.join(base, '.opencode', 'skills'), 'project', 'opencode', ['opencode']);
    add(path.join(base, '.factory', 'skills'), 'project', 'droid', ['droid']);
    add(path.join(base, '.kimi-code', 'skills'), 'project', 'kimi', ['kimi']);
    add(path.join(base, '.grok', 'skills'), 'project', 'grok', ['grok']);
    add(path.join(base, '.agent', 'skills'), 'project', 'antigravity', ['antigravity', 'droid']);
  }
  return roots;
}

function warn(ctx, message) {
  if (Array.isArray(ctx.warnings) && !ctx.warnings.includes(message)) ctx.warnings.push(message);
}

function parseScalar(raw) {
  const value = raw.trim();
  if (value.startsWith('"')) {
    try { return JSON.parse(value); } catch (_) { return value.slice(1, value.lastIndexOf('"')); }
  }
  if (value.startsWith("'")) return value.slice(1, value.lastIndexOf("'")).replace(/''/g, "'");
  return value.replace(/\s+#.*$/, '').trim();
}

function frontmatter(content) {
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!match) throw new Error('SKILL.md must start with YAML frontmatter');
  const lines = match[1].split(/\r?\n/);
  const values = {};
  for (let i = 0; i < lines.length; i++) {
    const field = lines[i].match(/^([A-Za-z][A-Za-z0-9_-]*):(?:\s*(.*))?$/);
    if (!field || !['name', 'description', 'version'].includes(field[1])) continue;
    const key = field[1];
    const raw = field[2] || '';
    if (/^[|>][+-]?$/.test(raw.trim())) {
      const block = [];
      while (i + 1 < lines.length && /^(?:\s+|$)/.test(lines[i + 1]) && lines[i + 1] !== '---') {
        block.push(lines[++i].replace(/^\s{1,4}/, ''));
      }
      values[key] = raw.trim()[0] === '>' ? block.join(' ').trim() : block.join('\n').trim();
    } else if (raw.trim()) values[key] = parseScalar(raw);
  }
  return { metadata: values, body: content.slice(match[0].length) };
}

function descriptionFromBody(body) {
  const paragraph = body.trim().split(/\n\s*\n/)[0] || '';
  return paragraph.replace(/^#+\s*/, '').trim().slice(0, 500);
}

function validateName(value) {
  if (typeof value !== 'string' || !NAME.test(value) || value === '.' || value === '..') {
    throw new Error('Skill name must use letters, numbers, dots, underscores or hyphens');
  }
  return value;
}

function skillDir(fileOrDirectory) {
  return path.basename(fileOrDirectory) === 'SKILL.md' ? path.dirname(fileOrDirectory) : fileOrDirectory;
}

function packageInfo(directory, filePath = path.join(directory, 'SKILL.md')) {
  const stat = fs.lstatSync(filePath);
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('SKILL.md must be a regular file');
  const { content } = readText(filePath, 1024 * 1024);
  const parsed = frontmatter(content);
  const name = parsed.metadata.name || path.basename(directory);
  validateName(name);
  const description = String(parsed.metadata.description || descriptionFromBody(parsed.body));
  return { name, description, version: parsed.metadata.version, content };
}

function withinKnownRoots(filePath, roots) {
  return roots.some((root) => inside(root, filePath));
}

function realPath(filePath) {
  try { return fs.realpathSync(filePath); } catch (_) { return path.resolve(filePath); }
}

function skillId(directory, namespace = '') {
  const physicalPath = realPath(directory);
  let identity = physicalPath;
  try {
    const stat = fs.statSync(physicalPath);
    if (stat.isDirectory()) identity += `:${stat.dev}:${stat.ino}`;
  } catch (_) { /* Native inventory can report paths that are temporarily unavailable. */ }
  return idFor('skill', namespace ? `${namespace}:${identity}` : identity);
}

function mergeRecord(map, root, logicalPath, packagePath, meta) {
  const physicalPath = realPath(packagePath);
  const identity = `${physicalPath}`;
  let record = map.get(identity);
  if (!record) {
    const owner = readOwnership(physicalPath, null);
    record = {
      id: skillId(physicalPath), name: meta.name, description: meta.description,
      scope: root.scope, source: root.source, path: physicalPath,
      version: meta.version, pluginId: undefined, editable: !root.readOnly && root.managed && owner !== 'imported' && owner !== 'invalid',
      removable: !root.readOnly && root.managed,
      physicalPath, primaryRoot: root.path, discoveryPaths: [], agentIds: new Set(),
      codexEntry: null, readOnly: root.readOnly || owner === 'imported' || owner === 'invalid', managed: root.managed,
    };
    map.set(identity, record);
  }
  const linkStat = (() => { try { return fs.lstatSync(logicalPath); } catch (_) { return null; } })();
  record.discoveryPaths.push({ path: logicalPath, rootPath: root.path, scope: root.scope,
    source: root.source, agentIds: root.agentIds, symlink: !!linkStat?.isSymbolicLink(), managed: root.managed });
  for (const agentId of root.agentIds) record.agentIds.add(agentId);
  if (root.scope === 'global' || record.scope !== 'global') record.scope = root.scope;
  if (record.source !== 'shared' && root.source === 'shared') record.source = 'shared';
  if (root.readOnly) { record.editable = false; record.removable = false; record.readOnly = true; }
  record.managed ||= root.managed;
  if (!root.managed && !record.managed) { record.editable = false; record.removable = false; }
  return record;
}

function readOwnership(directory, fallback) {
  const marker = path.join(directory, OWNED_FILE);
  try {
    const stat = fs.lstatSync(marker);
    if (!stat.isFile() || stat.isSymbolicLink()) return 'invalid';
  } catch (error) {
    if (error.code === 'ENOENT') return fallback;
    return 'invalid';
  }
  try {
    const data = readJson(marker);
    if (data.owner === 'tabdesk' && data.kind === 'owned') return 'owned';
    if (data.owner === 'tabdesk' && data.kind === 'imported') return 'imported';
    return 'invalid';
  } catch (_) { return 'invalid'; }
}

function scanRoot(ctx, root, roots, map) {
  let visited = 0;
  const scan = (directory, depth = 0) => {
    if (depth > 8 || visited++ > 2000) return;
    let entries;
    try { entries = fs.readdirSync(directory, { withFileTypes: true }); }
    catch (error) { if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') warn(ctx, `Could not read skills at ${directory}: ${error.message}`); return; }
    for (const entry of entries) {
      if (['.git', 'node_modules', '.tabdesk-trash'].includes(entry.name) || root.skipNames?.includes(entry.name)) continue;
      const candidate = path.join(directory, entry.name);
      let stat;
      try { stat = fs.lstatSync(candidate); } catch (_) { continue; }
      if (stat.isSymbolicLink()) {
        let target;
        try { target = fs.realpathSync(candidate); } catch (_) { continue; }
        if (!withinKnownRoots(target, roots.map((item) => item.path))) continue;
        try {
          const targetStat = fs.statSync(target);
          if (targetStat.isDirectory() && fs.existsSync(path.join(target, 'SKILL.md'))) {
            const meta = packageInfo(target);
            mergeRecord(map, root, candidate, target, meta);
          }
        } catch (error) { warn(ctx, `Could not read skill at ${candidate}: ${error.message}`); }
        continue;
      }
      if (!stat.isDirectory()) continue;
      const skillFile = path.join(candidate, 'SKILL.md');
      if (fs.existsSync(skillFile)) {
        try { mergeRecord(map, root, candidate, candidate, packageInfo(candidate, skillFile)); }
        catch (error) { warn(ctx, `Could not read skill at ${candidate}: ${error.message}`); }
      } else scan(candidate, depth + 1);
    }
  };
  try {
    const stat = fs.lstatSync(root.path);
    if (!stat.isDirectory() && !stat.isSymbolicLink()) return;
    if (stat.isSymbolicLink() && !withinKnownRoots(fs.realpathSync(root.path), roots.map((item) => item.path))) return;
    const filePath = root.skillFile || path.join(root.path, 'SKILL.md');
    if (fs.existsSync(filePath)) {
      try { mergeRecord(map, root, root.path, root.path, packageInfo(root.path, filePath)); }
      catch (error) { warn(ctx, `Could not read skill at ${root.path}: ${error.message}`); }
      return;
    }
    scan(root.path);
  } catch (error) { if (error.code !== 'ENOENT') warn(ctx, `Could not read skills at ${root.path}: ${error.message}`); }
  if (visited > 2000) warn(ctx, `Skill scan stopped after 2000 directories at ${root.path}`);
}

function enabledConfigFiles(ctx, agentId) {
  const home = path.resolve(ctx.home || os.homedir());
  const ancestors = projectAncestors(ctx.projectPath);
  if (agentId === 'claude') {
    const files = [path.join(claudeHome(ctx), 'settings.json')];
    for (const base of ancestors) files.push(path.join(base, '.claude', 'settings.json'), path.join(base, '.claude', 'settings.local.json'));
    return files;
  }
  if (agentId === 'opencode') {
    return openCodeConfigSources(ctx, ancestors).map((entry) => entry.path);
  }
  if (agentId === 'droid') {
    const files = [path.join(home, '.factory', 'settings.json')];
    for (const base of ancestors) files.push(path.join(base, '.factory', 'settings.json'), path.join(base, '.factory', 'settings.local.json'));
    return files;
  }
  return [];
}

function readConfig(file, ctx) {
  try { return readJson(file); }
  catch (error) { if (error.code === 'ENOENT') return null; warn(ctx, `Could not read skills config at ${file}: ${error.message}`); return null; }
}

function wildcardMatch(pattern, value) {
  let source = '^';
  for (const char of pattern) {
    if (char === '*') source += '.*';
    else if (char === '?') source += '.';
    else source += char.replace(/[|\\{}()[\]^$+?.]/g, '\\$&');
  }
  return new RegExp(`${source}$`).test(value);
}

function openCodeSkillRule(config, name) {
  const value = config?.permission?.skill;
  if (typeof value === 'string') return { matched: true, value };
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    let rule = { matched: false };
    for (const [pattern, permission] of Object.entries(value)) {
      if (wildcardMatch(pattern, name)) rule = { matched: true, value: permission };
    }
    return rule;
  }
  return { matched: false };
}

function skillPermission(config, name) {
  const rule = openCodeSkillRule(config, name);
  return rule.matched && typeof rule.value === 'string' ? rule.value : undefined;
}

function inlineOpenCodeConfig(ctx) {
  const content = runtimeEnv(ctx, 'OPENCODE_CONFIG_CONTENT');
  if (typeof content !== 'string' || !content.trim()) return { config: null };
  const errors = [];
  const config = jsonc.parse(content, errors, { allowTrailingComma: true });
  if (errors.length || !config || typeof config !== 'object' || Array.isArray(config)) {
    return { config: null, error: 'OPENCODE_CONFIG_CONTENT is invalid' };
  }
  return { config };
}

function inlineOpenCodeStatus(inline, name) {
  if (!inline) return null;
  if (inline.error) return { blocked: true, enabled: null, reason: inline.error };
  const rule = openCodeSkillRule(inline.config, name);
  if (!rule.matched) return null;
  if (rule.value === 'deny') return { blocked: true, enabled: false, reason: 'OPENCODE_CONFIG_CONTENT overrides this skill permission' };
  if (['allow', 'ask'].includes(rule.value)) return { blocked: true, enabled: true, reason: 'OPENCODE_CONFIG_CONTENT overrides this skill permission' };
  return { blocked: true, enabled: null, reason: 'OPENCODE_CONFIG_CONTENT has an unsupported skill permission' };
}

function configuredEnabled(ctx, record, agentId, openCodeInline) {
  if (agentId === 'codex') return typeof record.codexEntry?.enabled === 'boolean' ? record.codexEntry.enabled : null;
  let state = true;
  const files = enabledConfigFiles(ctx, agentId);
  for (const file of files) {
    const config = readConfig(file, ctx);
    if (!config) continue;
    if (agentId === 'claude') {
      const override = config.skillOverrides?.[record.name];
      if (['on', 'off', 'name-only', 'user-invocable-only'].includes(override)) state = override !== 'off';
    } else if (agentId === 'opencode') {
      const permission = skillPermission(config, record.name);
      if (permission === 'deny') state = false;
      else if (['allow', 'ask'].includes(permission)) state = true;
      else if (permission !== undefined) state = null;
    } else if (agentId === 'droid' && Array.isArray(config.disabledSkills)) {
      state = !config.disabledSkills.includes(record.name);
    }
  }
  if (agentId === 'opencode') {
    const override = inlineOpenCodeStatus(openCodeInline, record.name);
    if (override) return override.enabled;
  }
  return state;
}

function nativeToggle(agentId) {
  return ['codex', 'claude', 'opencode', 'droid'].includes(agentId);
}

async function codexSkills(ctx) {
  if (typeof ctx.rpc !== 'function' || !agentInfo(ctx, 'codex')) return [];
  const cwd = ctx.projectPath || ctx.home;
  try {
    const result = await ctx.rpc('skills/list', {
      cwds: ctx.projectPath ? [ctx.projectPath] : [], forceReload: true,
    }, { cwd });
    return (result?.data || []).flatMap((entry) => entry.skills || []);
  } catch (error) {
    warn(ctx, `Codex skills could not be refreshed: ${error.message}`);
    return [];
  }
}

function scopeFromCodex(scope) {
  return scope === 'repo' ? 'project' : 'global';
}

async function recordsFor(ctx) {
  const roots = rootDescriptors(ctx);
  const map = new Map();
  for (const root of roots) scanRoot(ctx, root, roots, map);
  const openCodeInline = inlineOpenCodeConfig(ctx);
  const codex = await codexSkills(ctx);
  const codexByPath = new Map();
  for (const entry of codex) {
    if (!entry?.path || !entry.name) continue;
    const directory = skillDir(entry.path);
    const resolved = realPath(directory);
    const record = map.get(resolved);
    if (record) {
      record.codexEntry = entry;
      record.agentIds.add('codex');
      if (entry.pluginId) {
        record.pluginId = entry.pluginId;
        record.source = 'plugin';
        record.readOnly = true;
        record.editable = false;
        record.removable = false;
      }
      continue;
    }
    const pluginId = entry.pluginId || undefined;
    const system = ['system', 'admin'].includes(entry.scope);
    const newRecord = {
      id: skillId(resolved, pluginId || 'codex'), name: entry.name,
      description: entry.description || '', scope: scopeFromCodex(entry.scope),
      source: pluginId ? 'plugin' : system ? 'system' : 'codex', path: resolved,
      version: undefined, pluginId, editable: false, removable: false,
      physicalPath: resolved, primaryRoot: null, discoveryPaths: [],
      agentIds: new Set(['codex']), codexEntry: entry, readOnly: true,
    };
    codexByPath.set(`${pluginId || ''}:${resolved}`, newRecord);
  }
  for (const record of codexByPath.values()) map.set(`${record.pluginId || ''}:${record.physicalPath}`, record);
  return [...map.values()].map((record) => ({
    id: record.id, kind: 'skill', name: record.name, description: record.description,
    scope: record.scope, source: record.source, path: record.path,
    ...(record.version ? { version: record.version } : {}),
    ...(record.pluginId ? { pluginId: record.pluginId } : {}),
    agents: (ctx.agents || []).map(({ id, label }) => {
      const available = record.agentIds.has(id);
      if (!available) return { id, label: label || id, enabled: null, toggle: false, reason: 'not-discovered' };
      const enabled = configuredEnabled(ctx, record, id, openCodeInline);
      const inlineOverride = id === 'opencode' ? inlineOpenCodeStatus(openCodeInline, record.name) : null;
      const toggle = nativeToggle(id) && record.source !== 'plugin' && !inlineOverride?.blocked;
      return { id, label: label || id, enabled, toggle,
        ...(!toggle ? { reason: record.source === 'plugin' ? 'The owning plugin controls this skill' : inlineOverride?.reason || 'This runtime has no confirmed per-skill toggle' } : {}) };
    }),
    editable: record.editable, removable: record.removable,
  })).sort((a, b) => a.name.localeCompare(b.name) || a.path.localeCompare(b.path));
}

async function list(ctx) {
  return recordsFor(ctx);
}

async function resolveRecord(ctx, id) {
  if (typeof id !== 'string' || !id) throw new Error('A skill selection is required');
  const records = await recordsFor(ctx);
  const row = records.find((item) => item.id === id);
  if (!row) throw new Error('This skill is no longer available; refresh the list');
  const roots = rootDescriptors(ctx);
  const map = new Map();
  for (const root of roots) scanRoot(ctx, root, roots, map);
  const pathRecord = map.get(realPath(skillDir(row.path)));
  if (pathRecord && pathRecord.id !== id) throw new Error('This skill is no longer available; refresh the list');
  const record = pathRecord || [...map.values()].find((item) => item.id === id);
  if (record && record.id !== id) throw new Error('This skill is no longer available; refresh the list');
  if (record) {
    if (row.pluginId) { record.pluginId = row.pluginId; record.source = 'plugin'; }
    if (row.source === 'system' || row.source === 'plugin') { record.readOnly = true; record.editable = false; record.removable = false; }
    return record;
  }
  if (row.source === 'system' || row.source === 'plugin' || row.source === 'codex') {
    const record = { ...row, physicalPath: skillDir(row.path), discoveryPaths: [], primaryRoot: null,
      agentIds: new Set(row.agents.filter((agent) => agent.enabled !== null).map((agent) => agent.id)),
      readOnly: row.source !== 'codex', editable: false, removable: false };
    if (row.pluginId) record.readOnly = true;
    return record;
  }
  throw new Error('This skill is no longer available; refresh the list');
}

function skillFile(record) { return path.join(record.physicalPath || record.path, 'SKILL.md'); }

async function read(ctx, args) {
  const record = await resolveRecord(ctx, args?.id);
  const file = skillFile(record);
  const result = readText(file, 1024 * 1024);
  return { ok: true, content: result.content, revision: result.revision };
}

function sharedWarning(record) {
  return record.source === 'shared' ? ['This skill uses shared files; edits affect every runtime that reads this package.'] : [];
}

async function write(ctx, args) {
  const record = await resolveRecord(ctx, args?.id);
  if (!record.editable || record.readOnly || record.pluginId) throw new Error('This skill is read-only');
  const parsed = packageInfoFromContent(path.basename(record.physicalPath || record.path), args.content);
  if (parsed.name !== record.name) throw new Error('The SKILL.md name cannot change while editing a skill');
  const result = writeText(skillFile(record), args.content, args.revision);
  return { ok: true, content: result.content, revision: result.revision, warnings: sharedWarning(record) };
}

function destination(ctx, scope, agent) {
  if (!['global', 'project'].includes(scope)) throw new Error('Choose a global or project scope');
  if (scope === 'project' && !ctx.projectPath) throw new Error('Choose an admitted project first');
  const roots = rootDescriptors(ctx);
  if (agent === 'shared') {
    const expected = scope === 'project'
      ? path.join(path.resolve(ctx.projectPath), '.agents', 'skills')
      : path.join(path.resolve(ctx.home || os.homedir()), '.agents', 'skills');
    const root = roots.find((item) => item.scope === scope && item.source === 'shared' && item.path === expected);
    if (!root) throw new Error('The shared skills root is unavailable');
    return root.path;
  }
  const spec = AGENT_ROOTS[agent];
  if (!spec) throw new Error('This runtime has no confirmed writable skills root');
  if (!spec[scope]) throw new Error(`${agent} has no isolated ${scope} skills root; choose shared`);
  const root = spec[scope](ctx);
  const described = roots.find((item) => item.path === root && item.scope === scope);
  if (!described) throw new Error('This runtime has no confirmed writable skills root');
  return root;
}

function yamlQuote(value) { return JSON.stringify(String(value)); }

function buildSkill(name, description, body) {
  return `---\nname: ${yamlQuote(name)}\ndescription: ${yamlQuote(description)}\n---\n\n${body || `# ${name}\n\n`}`;
}

function marker(kind) { return `${JSON.stringify({ owner: 'tabdesk', kind, version: 1 }, null, 2)}\n`; }

function pathExists(target) {
  try { fs.lstatSync(target); return true; } catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}

function lexicalSafeRoot(base, root) {
  if (!inside(base, root)) throw new Error('Skill destination escaped its managed root');
}

function ensureDestinationRoot(ctx, root, scope) {
  const base = scope === 'project' ? path.resolve(ctx.projectPath) : [
    path.resolve(ctx.home || os.homedir()), codexHome(ctx), claudeHome(ctx),
    kimiHome(ctx), grokHome(ctx), xdgHome(ctx),
  ].find((candidate) => inside(candidate, root));
  if (!base) throw new Error('Skill destination is outside the configured runtime homes');
  lexicalSafeRoot(base, root);
  const realBase = fs.realpathSync(base);
  let current = base;
  for (const segment of path.relative(base, root).split(path.sep).filter(Boolean)) {
    current = path.join(current, segment);
    try {
      const stat = fs.lstatSync(current);
      if (!stat.isDirectory() && !stat.isSymbolicLink()) throw new Error('A skill root parent is not a directory');
      if (!inside(realBase, fs.realpathSync(current))) throw new Error('Skill root resolves outside its managed home or project');
    } catch (error) {
      if (error.code === 'ENOENT') break;
      throw error;
    }
  }
  fs.mkdirSync(root, { recursive: true });
  const resolved = fs.realpathSync(root);
  if (!inside(realBase, resolved)) throw new Error('Skill root resolves outside its managed home or project');
  return resolved;
}

async function create(ctx, args) {
  const name = validateName(args?.name);
  const description = typeof args.description === 'string' ? args.description.trim() : '';
  if (!description || Buffer.byteLength(description) > 4000) throw new Error('A description under 4000 bytes is required');
  const scope = args.scope || 'global';
  const root = destination(ctx, scope, args.agent || 'shared');
  const rootPath = ensureDestinationRoot(ctx, root, scope);
  const target = path.join(rootPath, name);
  if (!inside(rootPath, target) || pathExists(target)) throw new Error('A skill with this name already exists in that location');
  const links = (args.agent || 'shared') === 'shared' ? plannedSharedLinks(ctx, scope, name, target) : [];
  const content = typeof args.content === 'string' && args.content.startsWith('---')
    ? args.content : buildSkill(name, description, args.content);
  const parsed = packageInfoFromContent(name, content);
  if (parsed.name !== name) throw new Error('The SKILL.md name must match the selected name');
  const stage = path.join(rootPath, `.tabdesk-${crypto.randomUUID()}.tmp`);
  const createdLinks = [];
  let installedIdentity;
  try {
    fs.mkdirSync(stage, { mode: 0o700 });
    fs.writeFileSync(path.join(stage, 'SKILL.md'), content, { flag: 'wx', mode: 0o600 });
    fs.writeFileSync(path.join(stage, OWNED_FILE), marker('owned'), { flag: 'wx', mode: 0o600 });
    if (pathExists(target)) throw new Error('A skill with this name appeared during creation');
    fs.renameSync(stage, target);
    installedIdentity = fs.lstatSync(target);
    for (const { root: linkRootPath, link } of links) {
      const safeLinkRoot = ensureDestinationRoot(ctx, linkRootPath, scope);
      const safeLink = path.join(safeLinkRoot, name);
      if (pathExists(safeLink)) throw new Error(`A skill with this name appeared at ${safeLink}`);
      fs.symlinkSync(path.relative(path.dirname(safeLink), target), safeLink, 'dir');
      createdLinks.push(safeLink);
    }
    return { ok: true, item: (await recordsFor(ctx)).find((item) => item.path === target) || null };
  } catch (error) {
    for (const link of createdLinks) { try { fs.unlinkSync(link); } catch (_) { /* keep the original failure */ } }
    removeNewDirectory(stage);
    if (installedIdentity) {
      try {
        const current = fs.lstatSync(target);
        if (current.dev === installedIdentity.dev && current.ino === installedIdentity.ino && current.isDirectory()) removeNewDirectory(target);
      } catch (cleanupError) { if (cleanupError.code !== 'ENOENT') warn(ctx, `Could not roll back the new skill at ${target}: ${cleanupError.message}`); }
    }
    throw error;
  }
}

function packageInfoFromContent(directoryName, content) {
  if (Buffer.byteLength(content) > 1024 * 1024) throw new Error('SKILL.md exceeds the size limit');
  const parsed = frontmatter(content);
  const name = parsed.metadata.name || directoryName;
  validateName(name);
  return { name, description: String(parsed.metadata.description || descriptionFromBody(parsed.body)), version: parsed.metadata.version };
}

function removeNewDirectory(directory) {
  try {
    const stat = fs.lstatSync(directory);
    if (stat.isDirectory() && !stat.isSymbolicLink()) fs.rmSync(directory, { recursive: true, force: true });
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
}

function validateSource(source) {
  let url;
  try { url = new URL(source); } catch (_) { url = null; }
  if (!url) return { kind: 'local', path: path.resolve(source) };
  if (url.protocol !== 'https:' || url.username || url.password || (url.port && url.port !== '443')) {
    throw new Error('Skill sources must be local folders or HTTPS Git URLs without credentials');
  }
  return { kind: 'git', url: url.href };
}

async function materializeSource(ctx, source) {
  if (typeof source !== 'string' || !source.trim()) throw new Error('Choose a local skill folder or HTTPS Git source');
  const parsed = validateSource(source.trim());
  if (parsed.kind === 'local') {
    const stat = fs.statSync(parsed.path);
    if (!stat.isDirectory()) throw new Error('The selected source is not a folder');
    return { root: fs.realpathSync(parsed.path), cleanup: async () => {} };
  }
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'tabdesk-skills-'));
  const checkout = path.join(temp, 'source');
  try {
    await ctx.run('git', [
      '-c', 'core.hooksPath=/dev/null', '-c', 'core.attributesFile=/dev/null',
      'clone', '--template=/dev/null', '--depth', '1', '--no-recurse-submodules', '--', parsed.url, checkout,
    ], { cwd: temp, timeout: 120000, env: {
      GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_COUNT: '0',
      GIT_CONFIG_PARAMETERS: '', GIT_TERMINAL_PROMPT: '0',
    } });
    return { root: checkout, cleanup: async () => fs.promises.rm(temp, { recursive: true, force: true }) };
  } catch (error) {
    await fs.promises.rm(temp, { recursive: true, force: true });
    throw error;
  }
}

function walkPackages(sourceRoot) {
  const found = [];
  let visited = 0;
  const visit = (directory, depth) => {
    if (depth > MAX_SOURCE_DEPTH) throw new Error('Skill source nesting exceeds the complete-preview limit');
    if (visited >= MAX_SOURCE_DIRECTORIES) throw new Error('Skill source exceeds the complete-preview directory limit');
    visited++;
    const entries = fs.readdirSync(directory, { withFileTypes: true });
    if (entries.some((entry) => entry.name === 'SKILL.md')) {
      found.push(directory);
      return;
    }
    for (const entry of entries) {
      if (entry.name === '.git' || entry.name === 'node_modules') continue;
      const candidate = path.join(directory, entry.name);
      const stat = fs.lstatSync(candidate);
      if (stat.isDirectory() && !stat.isSymbolicLink()) visit(candidate, depth + 1);
    }
  };
  const sourceStat = fs.lstatSync(sourceRoot);
  if (!sourceStat.isDirectory() || sourceStat.isSymbolicLink()) throw new Error('Source must be a real folder');
  visit(sourceRoot, 0);
  return found;
}

function validatePackage(directory, sourceRoot) {
  const rootStat = fs.lstatSync(directory);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) throw new Error('Skill package must be a regular directory');
  const canonicalRoot = fs.realpathSync(directory);
  const packageFile = path.join(directory, 'SKILL.md');
  const info = packageInfo(directory, packageFile);
  let bytes = 0, entriesCount = 0, files = 0;
  const walk = (current) => {
    const entries = fs.readdirSync(current, { withFileTypes: true });
    for (const entry of entries) {
      if (++entriesCount > MAX_PACKAGE_FILES) throw new Error('Skill package has too many entries');
      const full = path.join(current, entry.name);
      const stat = fs.lstatSync(full);
      if (entry.name === OWNED_FILE) throw new Error(`${OWNED_FILE} is reserved for TabDesk`);
      if (stat.isSymbolicLink()) {
        const link = fs.readlinkSync(full);
        if (path.isAbsolute(link)) throw new Error(`Absolute symlink is not allowed: ${entry.name}`);
        const target = path.resolve(path.dirname(full), link);
        if (!inside(canonicalRoot, target)) throw new Error(`Symlink escapes the skill package: ${entry.name}`);
        const realTarget = fs.realpathSync(full);
        if (!inside(canonicalRoot, realTarget)) throw new Error(`Symlink escapes the skill package: ${entry.name}`);
        continue;
      }
      if (stat.isDirectory()) { walk(full); continue; }
      if (!stat.isFile()) throw new Error(`Special files are not allowed: ${entry.name}`);
      files++;
      if (stat.size > MAX_PACKAGE_BYTES || (bytes += stat.size) > MAX_PACKAGE_BYTES) throw new Error('Skill package exceeds the 20 MB limit');
    }
  };
  walk(directory);
  return { ...info, bytes, files, path: directory, sourceRoot };
}

async function inspectSource(ctx, source) {
  const materialized = await materializeSource(ctx, source);
  try {
    const packages = [];
    const warnings = [];
    for (const directory of walkPackages(materialized.root)) {
      try { packages.push(validatePackage(directory, materialized.root)); }
      catch (error) { warnings.push(`${path.relative(materialized.root, directory) || '.'}: ${error.message}`); }
    }
    const seen = new Set();
    for (const item of packages) {
      if (seen.has(item.name)) throw new Error(`Source contains more than one skill named "${item.name}"`);
      seen.add(item.name);
    }
    if (!packages.length && warnings.length) throw new Error(warnings.join('; '));
    return { materialized, packages, warnings };
  } catch (error) {
    await materialized.cleanup();
    throw error;
  }
}

async function preview(ctx, args) {
  const result = await inspectSource(ctx, args?.source);
  try {
    return { ok: true, items: result.packages.map(({ name, description, version, bytes, files }) => ({
      name, description, ...(version ? { version } : {}), bytes, files,
    })), warnings: result.warnings };
  } finally { await result.materialized.cleanup(); }
}

function linkRoot(ctx, scope, agentId) {
  const root = AGENT_ROOTS[agentId]?.[scope];
  if (!root) return null;
  return root(ctx);
}

function plannedSharedLinks(ctx, scope, name, target) {
  const links = [];
  const ids = scope === 'global' ? ['claude', 'antigravity'] : ['claude'];
  for (const id of ids) {
    const root = linkRoot(ctx, scope, id);
    if (!root) continue;
    if (pathExists(root) && realPath(root) === realPath(path.dirname(target))) continue;
    const link = path.join(root, name);
    if (!inside(root, link)) throw new Error('Shared skill link escaped its runtime root');
    try {
      const stat = fs.lstatSync(link);
      if (stat.isSymbolicLink() && realPath(link) === realPath(target)) continue;
      throw new Error(`A skill named "${name}" already exists at ${link}`);
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    links.push({ root, link, target, id });
  }
  return links;
}

async function install(ctx, args) {
  const name = validateName(args?.name);
  const scope = args.scope || 'global';
  const root = destination(ctx, scope, args.agent || 'shared');
  const rootPath = ensureDestinationRoot(ctx, root, scope);
  const target = path.join(rootPath, name);
  if (!inside(rootPath, target) || pathExists(target)) throw new Error('A skill with this name already exists in that location');
  const links = (args.agent || 'shared') === 'shared' ? plannedSharedLinks(ctx, scope, name, target) : [];
  const source = await inspectSource(ctx, args.source);
  let stage;
  let installedIdentity;
  const createdLinks = [];
  try {
    const item = source.packages.find((packageItem) => packageItem.name === name);
    if (!item) throw new Error(`The source has no skill named "${name}"`);
    const finalCheck = validatePackage(item.path, source.materialized.root);
    stage = path.join(rootPath, `.tabdesk-${crypto.randomUUID()}.tmp`);
    await fs.promises.cp(finalCheck.path, stage, { recursive: true, dereference: false, errorOnExist: true, force: false });
    validatePackage(stage, rootPath);
    fs.writeFileSync(path.join(stage, OWNED_FILE), marker('imported'), { flag: 'wx', mode: 0o600 });
    if (pathExists(target)) throw new Error('A skill with this name appeared during installation');
    fs.renameSync(stage, target);
    installedIdentity = fs.lstatSync(target);
    stage = null;
    for (const { root: linkRootPath, link, id } of links) {
      const safeLinkRoot = ensureDestinationRoot(ctx, linkRootPath, scope);
      const safeLink = path.join(safeLinkRoot, name);
      if (pathExists(safeLink)) throw new Error(`A skill with this name appeared at ${safeLink}`);
      fs.symlinkSync(path.relative(path.dirname(safeLink), target), safeLink, 'dir');
      createdLinks.push({ path: safeLink, id });
    }
    const row = (await recordsFor(ctx)).find((candidate) => candidate.path === target);
    return { ok: true, item: row || null, warnings: source.warnings };
  } catch (error) {
    for (const link of createdLinks) { try { fs.unlinkSync(link.path); } catch (_) { /* keep the original failure */ } }
    if (stage) removeNewDirectory(stage);
    if (installedIdentity) {
      try {
        const current = fs.lstatSync(target);
        if (current.dev === installedIdentity.dev && current.ino === installedIdentity.ino && current.isDirectory()) removeNewDirectory(target);
      } catch (cleanupError) { if (cleanupError.code !== 'ENOENT') warn(ctx, `Could not roll back the new skill at ${target}: ${cleanupError.message}`); }
    }
    throw error;
  } finally { await source.materialized.cleanup(); }
}

function configTarget(ctx, agentId) {
  if (agentId === 'claude') return ctx.projectPath
    ? path.join(ctx.projectPath, '.claude', 'settings.local.json')
    : path.join(claudeHome(ctx), 'settings.json');
  if (agentId === 'opencode') {
    const sources = openCodeConfigSources(ctx, projectAncestors(ctx.projectPath));
    const customDirectory = runtimeEnv(ctx, 'OPENCODE_CONFIG_DIR');
    const customFile = runtimeEnv(ctx, 'OPENCODE_CONFIG');
    const basePath = customDirectory
      ? path.join(openCodeConfigDirectory(ctx), 'opencode.json')
      : ctx.projectPath
        ? path.join(path.resolve(ctx.projectPath), 'opencode.json')
        : customFile
          ? path.resolve(customFile)
          : path.join(openCodeConfigDirectory(ctx), 'opencode.json');
    const baseIndex = sources.findIndex((entry) => entry.path === basePath);
    const candidates = (baseIndex < 0 ? sources : sources.slice(baseIndex)).filter((entry) => {
      try { return fs.statSync(entry.path).isFile(); } catch (_) { return false; }
    });
    return candidates.at(-1)?.path || basePath;
  }
  if (agentId === 'droid') return ctx.projectPath
    ? droidLocalConfig(ctx) || path.join(ctx.projectPath, '.factory', 'settings.json')
    : path.join(path.resolve(ctx.home || os.homedir()), '.factory', 'settings.json');
  return null;
}

function droidLocalConfig(ctx) {
  const ancestors = projectAncestors(ctx.projectPath);
  for (let index = ancestors.length - 1; index >= 0; index--) {
    const file = path.join(ancestors[index], '.factory', 'settings.local.json');
    const config = readConfig(file, ctx);
    if (Array.isArray(config?.disabledSkills)) return file;
  }
  return null;
}

async function rejectNameConflict(ctx, record, agentId) {
  const rows = await recordsFor(ctx);
  const roots = rootDescriptors(ctx);
  const current = new Map();
  for (const root of roots) scanRoot(ctx, root, roots, current);
  const pathRecord = current.get(realPath(record.physicalPath || record.path));
  if (pathRecord && pathRecord.id !== record.id) throw new Error('This skill is no longer available; refresh the list');
  if (!pathRecord && ![...current.values()].some((item) => item.id === record.id)
    && !rows.some((item) => item.id === record.id)) {
    throw new Error('This skill is no longer available; refresh the list');
  }
  const conflicts = [...current.values()].some((item) => item.name === record.name && item.id !== record.id && item.agentIds.has(agentId))
    || rows.some((item) => item.name === record.name && item.id !== record.id
      && item.agents.some((agent) => agent.id === agentId && agent.enabled !== null));
  if (conflicts) throw new Error(`${agentId} settings match skills by name, so "${record.name}" cannot be toggled without also affecting another package`);
}

async function setEnabled(ctx, args) {
  const record = await resolveRecord(ctx, args?.id);
  const agent = args?.agent;
  const state = args?.enabled;
  if (!agentInfo(ctx, agent)) throw new Error('Choose an installed agent');
  if (typeof state !== 'boolean') throw new Error('Choose on or off');
  if (!record.agentIds.has(agent)) throw new Error(`${agent} does not discover this skill`);
  if (record.source === 'plugin') throw new Error('The owning plugin controls this skill');
  if (!nativeToggle(agent)) throw new Error(`${agent} has no confirmed per-skill toggle`);
  if (agent === 'opencode') {
    const override = inlineOpenCodeStatus(inlineOpenCodeConfig(ctx), record.name);
    if (override?.blocked) throw new Error(override.reason || 'OPENCODE_CONFIG_CONTENT overrides this skill permission');
  }
  if (['claude', 'opencode', 'droid'].includes(agent)) await rejectNameConflict(ctx, record, agent);
  if (agent === 'codex') {
    if (typeof ctx.rpc !== 'function') throw new Error('Codex app-server is unavailable');
    const result = await ctx.rpc('skills/config/write', {
      path: path.resolve(record.physicalPath || record.path), enabled: state,
    }, { cwd: ctx.projectPath || ctx.home });
    const effective = result?.effectiveEnabled ?? result?.effective_enabled;
    if (effective !== undefined && effective !== state) throw new Error('Codex did not apply the requested skill state');
    return { ok: true, needsNewSession: true };
  }
  const file = configTarget(ctx, agent);
  if (!file) throw new Error(`${agent} has no supported skill configuration`);
  if (agent === 'claude') {
    updateJson(file, (config) => {
      config.skillOverrides ||= {};
      if (!config.skillOverrides || Array.isArray(config.skillOverrides) || typeof config.skillOverrides !== 'object') throw new Error('Invalid Claude skillOverrides setting');
      config.skillOverrides[record.name] = state ? 'on' : 'off';
      return config;
    });
  } else if (agent === 'opencode') {
    updateJson(file, (config) => {
      config.permission ||= {};
      if (!config.permission || Array.isArray(config.permission) || typeof config.permission !== 'object') throw new Error('Invalid OpenCode permission setting');
      const current = config.permission.skill;
      if (typeof current === 'string') config.permission.skill = { '*': current };
      else if (current === undefined) config.permission.skill = {};
      else if (!current || Array.isArray(current) || typeof current !== 'object') throw new Error('Invalid OpenCode skill permission setting');
      delete config.permission.skill[record.name];
      config.permission.skill[record.name] = state ? 'allow' : 'deny';
      return config;
    });
  } else if (agent === 'droid') {
    updateJson(file, (config) => {
      if (config.disabledSkills !== undefined && !Array.isArray(config.disabledSkills)) throw new Error('Invalid Droid disabledSkills setting');
      const disabled = new Set(config.disabledSkills || []);
      if (state) disabled.delete(record.name); else disabled.add(record.name);
      config.disabledSkills = [...disabled];
      return config;
    });
  }
  return { ok: true, needsNewSession: true };
}

async function recoverableMove(record) {
  const source = record.physicalPath;
  const stat = fs.lstatSync(source);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Only a real skill package can be moved to trash');
  const root = realPath(record.primaryRoot || path.dirname(source));
  const trashBase = path.dirname(root);
  const trash = path.join(trashBase, '.tabdesk-trash', 'skills');
  lexicalSafeRoot(trashBase, trash);
  const realBase = fs.realpathSync(trashBase);
  let current = trashBase;
  for (const segment of path.relative(trashBase, trash).split(path.sep).filter(Boolean)) {
    current = path.join(current, segment);
    try {
      const currentStat = fs.lstatSync(current);
      if (!currentStat.isDirectory() || currentStat.isSymbolicLink() || !inside(realBase, fs.realpathSync(current))) {
        throw new Error('Skill trash must stay inside its managed root');
      }
    } catch (error) { if (error.code !== 'ENOENT') throw error; else break; }
  }
  fs.mkdirSync(trash, { recursive: true, mode: 0o700 });
  if (!inside(realBase, fs.realpathSync(trash))) throw new Error('Skill trash must stay inside its managed root');
  const target = path.join(trash, `${path.basename(source)}-${Date.now()}-${crypto.randomUUID()}`);
  fs.renameSync(source, target);
  return target;
}

function directFor(record, agent) {
  return record.discoveryPaths.filter((entry) => entry.agentIds.includes(agent) && !entry.symlink);
}

async function remove(ctx, args) {
  const record = await resolveRecord(ctx, args?.id);
  if (!record.removable || record.readOnly && !record.primaryRoot) throw new Error('This skill cannot be removed from its native source');
  if (args?.all) {
    if (!record.primaryRoot) throw new Error('This skill cannot be moved to TabDesk trash');
    const aliases = record.discoveryPaths.filter((entry) => entry.symlink && realPath(entry.path) === record.physicalPath);
    const target = await recoverableMove(record);
    for (const entry of aliases) {
      try {
        fs.unlinkSync(entry.path);
      } catch (error) { if (error.code !== 'ENOENT') warn(ctx, `Could not remove a stale skill link at ${entry.path}: ${error.message}`); }
    }
    return { ok: true, trashed: true, recoveredAt: target };
  }
  const agent = args?.agent;
  if (!agentInfo(ctx, agent) || !record.agentIds.has(agent)) throw new Error('Choose an agent that currently discovers this skill');
  const paths = record.discoveryPaths.filter((entry) => entry.agentIds.includes(agent));
  const direct = directFor(record, agent);
  if (direct.length || !paths.length) {
    if (!nativeToggle(agent)) throw new Error(`${agent} discovers this shared skill directly and has no per-skill removal control`);
    const result = await setEnabled(ctx, { id: record.id, agent, enabled: false });
    return { ...result, detached: false };
  }
  let removed = 0;
  for (const entry of paths) {
    if (!entry.symlink) continue;
    try {
      if (realPath(entry.path) === record.physicalPath) { fs.unlinkSync(entry.path); removed++; }
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  if (!removed) throw new Error(`No removable skill link was found for ${agent}`);
  return { ok: true, detached: true };
}

module.exports = { list, read, write, create, preview, install, remove, setEnabled };
