const fs = require('fs');
const crypto = require('crypto');
const os = require('os');
const path = require('path');
const common = require('./common');

const { idFor, inside, readJson, updateJson } = common;
const MAX_MANIFEST_BYTES = 1024 * 1024;
const PLUGINS = {
  codex: { bin: 'codex', scopes: ['global'] },
  claude: { bin: 'claude', scopes: ['global', 'project'] },
  antigravity: { bin: 'agy', scopes: ['global'] },
  grok: { bin: 'grok', scopes: ['global', 'project'] },
  droid: { bin: 'droid', scopes: ['global', 'project'] },
  opencode: { bin: 'opencode', scopes: ['global', 'project'] },
};

function home(ctx) {
  return path.resolve(ctx.home || os.homedir());
}
function project(ctx) {
  return ctx.projectPath ? path.resolve(ctx.projectPath) : null;
}
function useProcessEnv(ctx) {
  return !ctx.home || home(ctx) === path.resolve(os.homedir());
}
function envHome(ctx, key, fallback) {
  const value = useProcessEnv(ctx) ? process.env[key] : null;
  return value && value.trim() ? path.resolve(value.trim()) : fallback;
}
function codexHome(ctx) {
  return envHome(ctx, 'CODEX_HOME', path.join(home(ctx), '.codex'));
}
function claudeHome(ctx) {
  return envHome(ctx, 'CLAUDE_CONFIG_DIR', path.join(home(ctx), '.claude'));
}
function grokHome(ctx) {
  return envHome(ctx, 'GROK_HOME', path.join(home(ctx), '.grok'));
}
function xdgHome(ctx) {
  return envHome(ctx, 'XDG_CONFIG_HOME', path.join(home(ctx), '.config'));
}

function warn(ctx, message) {
  if (Array.isArray(ctx.warnings) && !ctx.warnings.includes(message)) ctx.warnings.push(message);
}

function agent(ctx, id) {
  return (ctx.agents || []).find((item) => item.id === id);
}
function checkAgent(ctx, id) {
  if (!PLUGINS[id] || !agent(ctx, id))
    throw new Error('This runtime has no supported plugin manager');
}
function checkScope(ctx, runtime, scope) {
  if (!['global', 'project'].includes(scope)) throw new Error('Choose a global or project scope');
  if (scope === 'project' && !project(ctx)) throw new Error('Choose an admitted project first');
  if (!runtime.scopes.includes(scope))
    throw new Error(
      `${scope === 'global' ? 'Global' : 'Project'} plugins are not supported by this runtime`,
    );
}
function cwdFor(ctx, scope) {
  return scope === 'project' ? project(ctx) : home(ctx);
}

async function run(ctx, runtimeId, argv, cwd) {
  const runtime = PLUGINS[runtimeId];
  return ctx.run(runtime.bin, argv, { cwd: cwd || home(ctx), timeout: 30000 });
}

function parseJson(text, runtimeId) {
  try {
    return JSON.parse(String(text || '').trim() || '[]');
  } catch (_) {
    throw new Error(`${runtimeId} returned invalid plugin data`);
  }
}

function arrayField(value, fields) {
  for (const field of fields) if (Array.isArray(value?.[field])) return value[field];
  return null;
}

function flattenPluginRecords(value, inheritedId = '') {
  if (Array.isArray(value)) return value.flatMap((item) => flattenPluginRecords(item, inheritedId));
  if (!value || typeof value !== 'object') return [];
  const directId =
    value.pluginId ||
    value.selector ||
    value.id ||
    (typeof value.plugin === 'string' ? value.plugin : '');
  const lists = arrayField(value, ['installed', 'plugins', 'items', 'entries', 'results', 'data']);
  if (lists) return lists.flatMap((item) => flattenPluginRecords(item, inheritedId));
  if (directId || inheritedId || value.name) {
    return [
      {
        ...value,
        ...(!directId ? { pluginId: inheritedId || value.name } : {}),
      },
    ];
  }
  if (value.installedPlugins && typeof value.installedPlugins === 'object') {
    return Object.entries(value.installedPlugins).flatMap(([key, entry]) =>
      flattenPluginRecords(entry, key),
    );
  }
  const output = [];
  for (const [key, entry] of Object.entries(value)) {
    if (key === 'available' || key === 'marketplaces' || key === 'warnings') continue;
    if (Array.isArray(entry) || (entry && typeof entry === 'object'))
      output.push(...flattenPluginRecords(entry, key));
  }
  return output;
}

function selectedRecords(parsed, mode = 'installed') {
  if (!parsed || typeof parsed !== 'object') return [];
  if (mode === 'available') {
    const available = arrayField(parsed, [
      'available',
      'catalogue',
      'catalog',
      'marketplacePlugins',
    ]);
    return flattenPluginRecords(available || parsed).filter(
      (item) => item.installed !== true && item.isInstalled !== true,
    );
  }
  if (Array.isArray(parsed.installed)) return flattenPluginRecords(parsed.installed);
  if (Array.isArray(parsed.installedPlugins)) return flattenPluginRecords(parsed.installedPlugins);
  if (Array.isArray(parsed.plugins))
    return flattenPluginRecords(parsed.plugins).filter(
      (item) => item.installed !== false && item.isInstalled !== false,
    );
  if (parsed.installedPlugins && typeof parsed.installedPlugins === 'object')
    return flattenPluginRecords(parsed.installedPlugins);
  return flattenPluginRecords(parsed).filter(
    (item) => item.installed !== false && item.isInstalled !== false && item.available !== true,
  );
}

function selectorFor(record) {
  let selector = record.selector || record.pluginId || record.id || record.plugin;
  if (typeof selector !== 'string') return '';
  if (
    !selector.includes('@') &&
    typeof (record.marketplaceName || record.marketplace) === 'string'
  ) {
    selector += `@${record.marketplaceName || record.marketplace}`;
  }
  return selector.trim();
}

function normalizeScope(record, fallback) {
  const native = String(
    record.scope || record.installScope || record.pluginScope || '',
  ).toLowerCase();
  if (['user', 'global'].includes(native))
    return { scope: 'global', nativeScope: native || 'user' };
  if (['project', 'local', 'repo', 'repository', 'workspace'].includes(native)) {
    return { scope: 'project', nativeScope: native || 'project' };
  }
  if (native === 'cli') return { scope: 'global', nativeScope: native };
  if (native === 'config') return { scope: fallback, nativeScope: native };
  return { scope: fallback, nativeScope: fallback === 'global' ? 'user' : 'project' };
}

function grokInventoryScope(record) {
  const native = String(
    record.scope || record.installScope || record.pluginScope || '',
  ).toLowerCase();
  if (['project', 'local', 'repo', 'repository', 'workspace'].includes(native))
    return { scope: 'project', nativeScope: native };
  if (['user', 'global', 'cli', 'config'].includes(native))
    return { scope: 'global', nativeScope: native === 'global' ? 'user' : native };
  return null;
}

function stateFor(record) {
  if (typeof record.enabled === 'boolean') return record.enabled;
  if (typeof record.isEnabled === 'boolean') return record.isEnabled;
  if (typeof record.active === 'boolean') return record.active;
  const status = String(record.status || record.state || '').toLowerCase();
  if (['enabled', 'active', 'on'].includes(status)) return true;
  if (['disabled', 'inactive', 'off'].includes(status)) return false;
  return null;
}

function policyLocked(record) {
  const policy = record.policy;
  if (
    record.required === true ||
    record.managed === true ||
    record.locked === true ||
    record.removable === false
  )
    return true;
  if (typeof policy === 'string') return /required|managed|locked|read.only/i.test(policy);
  if (policy && typeof policy === 'object') {
    return (
      policy.required === true ||
      policy.managed === true ||
      policy.locked === true ||
      policy.removable === false ||
      policy.toggle === false
    );
  }
  return false;
}

function policyRequired(record) {
  return (
    record.required === true ||
    (record.policy && typeof record.policy === 'object' && record.policy.required === true) ||
    (typeof record.policy === 'string' && /required/i.test(record.policy))
  );
}

function safeInventorySelector(runtimeId, selector) {
  if (runtimeId === 'grok') {
    return (
      /^(?:cli|config|project|user)\/[a-f0-9]{8}\/[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(
        selector,
      ) ||
      /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}(?:@[A-Za-z0-9][A-Za-z0-9._-]{0,127})?$/.test(
        selector,
      )
    );
  }
  if (runtimeId === 'droid')
    return /^(?:@[A-Za-z0-9_.-]+\/)?[A-Za-z0-9][A-Za-z0-9._-]*(?:@[A-Za-z0-9][A-Za-z0-9._-]*(?:@(?:v?\d+(?:\.\d+){0,2}|[a-fA-F0-9]{8}))?)?$/.test(
      selector,
    );
  if (runtimeId === 'opencode')
    return /^(?:@[A-Za-z0-9_.-]+\/)?[A-Za-z0-9][A-Za-z0-9._-]*(?:@[A-Za-z0-9*^~<>=|./-]+)?$/.test(
      selector,
    );
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}(?:@[A-Za-z0-9][A-Za-z0-9._-]{0,127})?$/.test(selector);
}

function grokDirectSource(selector) {
  if (path.isAbsolute(selector)) return true;
  if (/^[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._-]*(?:@[A-Za-z0-9._/-]+)?(?:#[A-Za-z0-9._/-]+)?$/.test(selector))
    return !selector.includes('..');
  if (!/^https:\/\//i.test(selector)) return false;
  try {
    const url = new URL(selector);
    return url.protocol === 'https:' && !!url.hostname && !url.username && !url.password && !url.search && (!url.port || url.port === '443') && url.pathname !== '/';
  } catch (_) {
    return false;
  }
}

function grokSourceLabel(selector) {
  if (path.isAbsolute(selector)) return path.basename(selector) || selector;
  if (/^https:\/\//i.test(selector)) {
    try { return path.basename(new URL(selector).pathname).replace(/\.git$/i, '') || selector; }
    catch (_) { return selector; }
  }
  return selector.split('#')[0].split('@')[0].split('/').pop() || selector;
}

function grokPluginId(record, nativeScope) {
  const reported = String(record.pluginId || record.id || '');
  if (/^(?:cli|config|project|user)\/[a-f0-9]{8}\/[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(reported))
    return reported;
  const name = String(record.name || '');
  const pluginPath = record.path || record.installPath || record.directory;
  if (!name || !pluginPath || !path.isAbsolute(pluginPath)) return '';
  try {
    const canonical = fs.realpathSync(pluginPath);
    if (!fs.statSync(canonical).isDirectory()) return '';
    const digest = crypto.createHash('sha256').update(canonical).digest('hex').slice(0, 8);
    const scope = ['cli', 'config', 'project', 'user'].includes(nativeScope)
      ? nativeScope
      : 'user';
    return `${scope}/${digest}/${name}`;
  } catch (_) {
    return '';
  }
}

function canonicalDirectory(value) {
  if (typeof value !== 'string' || !path.isAbsolute(value)) return null;
  try {
    const canonical = fs.realpathSync(value);
    return fs.statSync(canonical).isDirectory() ? canonical : null;
  } catch (_) {
    return null;
  }
}

function codexSelector(record) {
  return selectorFor(record) || String(record.name || '');
}

function nameFromSelector(selector, runtimeId) {
  if (runtimeId === 'grok' && /^(?:cli|config|project|user)\/[a-f0-9]{8}\//.test(selector))
    return selector.split('/')[2];
  if (runtimeId === 'droid' && selector.startsWith('@')) {
    const slash = selector.indexOf('/');
    const marketplace = selector.indexOf('@', slash + 1);
    return selector.slice(0, marketplace < 0 ? selector.length : marketplace);
  }
  if (runtimeId === 'opencode' && selector.startsWith('@')) {
    const slash = selector.indexOf('/');
    const version = selector.indexOf('@', slash + 1);
    return selector.slice(0, version < 0 ? selector.length : version);
  }
  return selector.split('@')[0];
}

function parseAntigravity(text) {
  const lines = String(text || '').split(/\r?\n/);
  const records = [];
  for (const raw of lines) {
    const line = raw.trim().replace(/^[-*]\s*/, '');
    if (
      !line ||
      /^(no imported plugins?\.?|imported plugins:?|plugins?:?|name\s+version|[-=─]+)$/i.test(line)
    )
      continue;
    if (
      /^(error|warning|usage|plugin|installed|source|status|description|skills?|agents?|rules?|mcp|hooks?|marketplace|path|version)\s*:/i.test(
        line,
      )
    )
      continue;
    const tagged = line.match(/^\[(enabled|disabled)\]\s+([^\s|]+)(?:\s+(.*))?$/i);
    const match = tagged ? null : line.match(/^([^\s|]+)(?:\s+([^|]*))?/);
    if (!tagged && !match) continue;
    const name = (tagged ? tagged[2] : match[1]).replace(/[,;:]$/, '');
    if (!/^[A-Za-z0-9][A-Za-z0-9._@/-]{0,255}$/.test(name)) continue;
    const details = (
      tagged ? `[${tagged[1]}] ${tagged[3] || ''}` : line.slice(match[1].length)
    ).toLowerCase();
    const enabled = tagged
      ? tagged[1].toLowerCase() === 'enabled'
      : /\b(enabled|active)\b|✓|✔/.test(details)
        ? true
        : /\b(disabled|inactive)\b|✗|✘/.test(details)
          ? false
          : null;
    records.push({
      pluginId: name,
      name: name.split('@')[0],
      description: tagged?.[3] || '',
      enabled,
      installed: true,
    });
  }
  return records;
}

function selectorKey(runtimeId, scope, nativeScope, selector, extra = '') {
  return `${runtimeId}:${scope}:${nativeScope}:${selector}:${extra}`;
}

function pluginRoots(ctx, runtimeId, scope) {
  const p = project(ctx);
  if (runtimeId === 'codex')
    return [path.join(codexHome(ctx), 'plugins'), path.join(codexHome(ctx), 'plugins', 'cache')];
  if (runtimeId === 'claude')
    return scope === 'global'
      ? [path.join(claudeHome(ctx), 'plugins')]
      : [path.join(p, '.claude', 'plugins')];
  if (runtimeId === 'antigravity')
    return [path.join(home(ctx), '.gemini', 'antigravity-cli', 'plugins')];
  if (runtimeId === 'grok')
    return [
      ...(scope === 'global'
        ? [
            path.join(grokHome(ctx), 'plugins'),
            path.join(grokHome(ctx), 'installed-plugins'),
            path.join(home(ctx), '.claude', 'plugins'),
          ]
        : [path.join(p, '.grok', 'plugins'), path.join(p, '.claude', 'plugins')]),
    ];
  if (runtimeId === 'droid')
    return [
      scope === 'global'
        ? path.join(home(ctx), '.factory', 'plugins')
        : path.join(p, '.factory', 'plugins'),
    ];
  if (runtimeId === 'opencode')
    return [
      scope === 'global'
        ? path.join(common.openCodeConfigDirectory(ctx), 'plugins')
        : path.join(p, '.opencode', 'plugins'),
    ];
  return [];
}

function trustedPluginDir(ctx, runtimeId, scope, rawPath, selector) {
  const roots = pluginRoots(ctx, runtimeId, scope).map((value) => path.resolve(value));
  if (rawPath && typeof rawPath === 'string') {
    const candidate = path.resolve(scope === 'project' ? project(ctx) : home(ctx), rawPath);
    for (const root of roots) {
      if (!inside(root, candidate)) continue;
      try {
        const realRoot = fs.realpathSync(root);
        const realCandidate = fs.realpathSync(candidate);
        if (inside(realRoot, realCandidate) && fs.statSync(realCandidate).isDirectory())
          return realCandidate;
      } catch (_) {
        /* The native record can outlive its files; retain inventory without a path. */
      }
    }
  }
  const baseName = ['grok', 'droid'].includes(runtimeId)
    ? nameFromSelector(selector, runtimeId)
    : selector.split('@')[0];
  const exactName = selector.replace(/[^A-Za-z0-9._-]/g, '-');
  const matches = new Set();
  const exactMatches = new Set();
  let visited = 0;
  function search(directory, depth) {
    if (depth > 4 || visited++ > 1000) return;
    let entries;
    try {
      entries = fs.readdirSync(directory, { withFileTypes: true });
    } catch (_) {
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      const candidate = path.join(directory, entry.name);
      if (entry.name === baseName || entry.name === exactName) {
        try {
          const realCandidate = fs.realpathSync(candidate);
          if (inside(fs.realpathSync(directory), realCandidate)) {
            matches.add(realCandidate);
            if (entry.name === exactName) exactMatches.add(realCandidate);
          }
        } catch (_) {
          /* Ignore stale entries. */
        }
      }
      search(candidate, depth + 1);
    }
  }
  for (const root of roots) search(root, 0);
  if (exactMatches.size === 1) return [...exactMatches][0];
  if (exactMatches.size > 1) return null;
  return matches.size === 1 ? [...matches][0] : null;
}

function readManifest(directory, runtimeId) {
  if (!directory) return null;
  const byRuntime = {
    codex: ['plugin.json', '.codex-plugin/plugin.json'],
    claude: ['.claude-plugin/plugin.json', 'plugin.json'],
    droid: ['.factory-plugin/plugin.json', '.claude-plugin/plugin.json', 'plugin.json'],
    grok: ['.grok-plugin/plugin.json', '.claude-plugin/plugin.json', 'plugin.json'],
    antigravity: ['plugin.json'],
    opencode: ['plugin.json'],
  };
  const files = [
    ...(byRuntime[runtimeId] || []),
    '.claude-plugin/plugin.json',
    '.codex-plugin/plugin.json',
    '.factory-plugin/plugin.json',
    '.grok-plugin/plugin.json',
    'plugin.json',
    'gemini-extension.json',
    'manifest.json',
    'package.json',
  ].filter((file, index, all) => all.indexOf(file) === index);
  for (const relative of files) {
    const candidate = path.join(directory, relative);
    try {
      const stat = fs.statSync(candidate);
      if (!stat.isFile() || stat.size > MAX_MANIFEST_BYTES) continue;
      if (!inside(directory, fs.realpathSync(candidate))) continue;
      return { file: fs.realpathSync(candidate), value: readJson(candidate) };
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') continue;
    }
  }
  return null;
}

function safeChild(root, candidate) {
  try {
    const realRoot = fs.realpathSync(root);
    const realCandidate = fs.realpathSync(candidate);
    if (!inside(realRoot, realCandidate)) return null;
    return realCandidate;
  } catch (_) {
    return null;
  }
}

function skillMetadata(file) {
  try {
    const real = fs.realpathSync(file);
    const content = fs.readFileSync(real, 'utf8');
    if (Buffer.byteLength(content) > 1024 * 1024) return null;
    const header = content.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)?.[1] || '';
    const field = (name) => {
      const match = header.match(new RegExp(`^${name}:\\s*(.*)$`, 'm'));
      return match ? match[1].trim().replace(/^['"]|['"]$/g, '') : '';
    };
    const body = content.slice(content.indexOf('---', 3) + 3).trim();
    const description =
      field('description') ||
      body
        .split(/\n\s*\n/)[0]
        .replace(/^#+\s*/, '')
        .trim();
    return {
      name: field('name') || path.basename(path.dirname(real)),
      description: description.slice(0, 500),
      path: real,
    };
  } catch (_) {
    return null;
  }
}

function bundledSkills(directory, manifest) {
  if (!directory) return [];
  const candidates = [path.join(directory, 'skills')];
  if (typeof manifest?.skills === 'string')
    candidates.push(path.resolve(directory, manifest.skills));
  if (Array.isArray(manifest?.skills)) {
    for (const entry of manifest.skills)
      if (typeof entry === 'string') candidates.push(path.resolve(directory, entry));
  }
  const roots = [...new Set(candidates)].filter((candidate) => safeChild(directory, candidate));
  const found = new Map();
  let visited = 0;
  function scan(folder, depth) {
    if (depth > 5 || visited++ > 1000) return;
    let entries;
    try {
      entries = fs.readdirSync(folder, { withFileTypes: true });
    } catch (_) {
      return;
    }
    if (entries.some((entry) => entry.name === 'SKILL.md')) {
      const file = safeChild(directory, path.join(folder, 'SKILL.md'));
      const metadata = file && skillMetadata(file);
      if (metadata) found.set(metadata.path, metadata);
      return;
    }
    for (const entry of entries) {
      if (entry.isDirectory() && !entry.isSymbolicLink())
        scan(path.join(folder, entry.name), depth + 1);
    }
  }
  for (const root of roots) scan(root, 0);
  return [...found.values()];
}

function componentGroups(manifest, directory, skills) {
  const result = {
    skills: skills.map((item) => item.name),
    agents: [],
    commands: [],
    hooks: [],
    mcpServers: [],
    rules: [],
  };
  const add = (field, value) => {
    if (Array.isArray(value))
      result[field].push(
        ...value
          .map((item) => (typeof item === 'string' ? path.basename(item) : item?.name))
          .filter(Boolean),
      );
    else if (value && typeof value === 'object') result[field].push(...Object.keys(value));
  };
  add('agents', manifest?.agents || manifest?.droids);
  add('commands', manifest?.commands);
  add('hooks', manifest?.hooks);
  add('rules', manifest?.rules);
  add('mcpServers', manifest?.mcpServers || manifest?.mcp_servers);
  if (directory) {
    for (const [folder, field] of [
      ['agents', 'agents'],
      ['commands', 'commands'],
      ['hooks', 'hooks'],
      ['rules', 'rules'],
    ]) {
      const child = safeChild(directory, path.join(directory, folder));
      if (!child) continue;
      try {
        result[field].push(
          ...fs
            .readdirSync(child, { withFileTypes: true })
            .filter((item) => item.isFile())
            .map((item) => item.name),
        );
      } catch (_) {
        /* Optional component directory. */
      }
    }
    for (const file of ['mcp_config.json', 'hooks.json']) {
      const candidate = safeChild(directory, path.join(directory, file));
      if (!candidate) continue;
      try {
        const value = readJson(candidate);
        if (file === 'mcp_config.json')
          add('mcpServers', value.mcpServers || value.mcp_servers || value);
        else add('hooks', value.hooks || value);
      } catch (_) {
        /* Optional native component manifest. */
      }
    }
  }
  for (const key of Object.keys(result)) result[key] = [...new Set(result[key])].sort();
  return result;
}

function componentList(groups) {
  return Object.entries(groups).flatMap(([type, names]) => names.map((name) => ({ type, name })));
}

function makeRow(ctx, runtimeId, scope, nativeScope, record, extra = {}) {
  const selector = extra.selector || selectorFor(record);
  if (!selector || !safeInventorySelector(runtimeId, selector)) return null;
  const key = selectorKey(runtimeId, scope, nativeScope, selector, extra.identity || '');
  const directory = extra.skipDirectoryLookup
    ? null
    : extra.directory || trustedPluginDir(
        ctx,
        runtimeId,
        scope,
        record.installPath || record.path || record.directory,
        selector,
      );
  const manifestRecord = readManifest(directory, runtimeId);
  const manifest = manifestRecord?.value || {};
  const skills = bundledSkills(directory, manifest);
  const groups = componentGroups(manifest, directory, skills);
  const components = componentList(groups);
  const locked = policyLocked(record);
  const enabled = extra.enabled !== undefined ? extra.enabled : stateFor(record);
  const toggleSupported = ['codex', 'claude', 'antigravity', 'grok', 'droid'].includes(runtimeId);
  const toggle = toggleSupported && !locked && enabled !== null && extra.toggle !== false;
  const runtimeEntry = agent(ctx, runtimeId);
  const agents = (ctx.agents || []).map(({ id, label }) =>
    id === runtimeId
      ? {
          id,
          label: label || id,
          enabled,
          toggle,
          ...(!toggle
            ? {
                reason: locked
                  ? 'Managed by runtime policy'
                  : (extra.toggleReason ||
                    (toggleSupported
                      ? 'The runtime did not report plugin state'
                      : 'This runtime has no confirmed plugin toggle')),
              }
            : {}),
        }
      : { id, label: label || id, enabled: null, toggle: false, reason: 'not-installed' },
  );
  const rawPolicy = record.policy;
  const name = record.name || manifest.name || nameFromSelector(selector, runtimeId);
  const description =
    record.description || manifest.description || manifest.metadata?.description || '';
  const pluginPath = directory || record.installPath || record.path || extra.configPath || null;
  return {
    id: idFor('plugin', key),
    kind: 'plugin',
    name: String(name),
    description: String(description),
    scope,
    source: runtimeId,
    runtimeId,
    agentId: runtimeId,
    selector,
    nativeScope,
    path: pluginPath,
    version: record.version || manifest.version || undefined,
    pluginId: record.pluginId || record.id || selector,
    agents,
    editable: false,
    removable: !!extra.removable && !locked,
    ...(extra.removalReason ? { removalReason: extra.removalReason } : {}),
    ...(policyRequired(record) ? { required: true } : {}),
    ...(extra.projectOverride ? { projectOverride: true } : {}),
    ...(locked
      ? { policyControlled: true, policy: rawPolicy || 'managed' }
      : rawPolicy
        ? { policy: rawPolicy }
        : {}),
    components,
    componentGroups: groups,
    bundledSkills: skills,
    ...(manifestRecord ? { manifestPath: manifestRecord.file } : {}),
    ...(extra.configPath ? { configPath: extra.configPath, configKey: extra.configKey } : {}),
  };
}

async function jsonInventory(ctx, runtimeId, scope, argv, mode = 'installed') {
  const output = await run(ctx, runtimeId, argv, cwdFor(ctx, scope));
  return selectedRecords(parseJson(output.stdout, runtimeId), mode);
}

async function listCodex(ctx) {
  const installed = await jsonInventory(ctx, 'codex', 'global', ['plugin', 'list', '--json']);
  let projectStatus = new Map();
  if (project(ctx)) {
    try {
      const effective = await jsonInventory(ctx, 'codex', 'project', ['plugin', 'list', '--json']);
      projectStatus = new Map(effective.map((record) => [codexSelector(record), stateFor(record)]));
    } catch (error) {
      warn(ctx, `Codex project plugin status could not be read: ${error.message}`);
    }
  }
  const rows = [];
  for (const record of installed) {
    if (record.installed === false || record.isInstalled === false) continue;
    const selector = codexSelector(record);
    if (!selector) continue;
    const globalEnabled = stateFor(record);
    const projectEnabled = projectStatus.get(selector);
    const changed =
      projectEnabled !== undefined &&
      projectEnabled !== null &&
      globalEnabled !== null &&
      projectEnabled !== globalEnabled;
    const row = makeRow(ctx, 'codex', 'global', 'user', record, {
      selector,
      enabled:
        project(ctx) && projectEnabled !== undefined && projectEnabled !== null
          ? projectEnabled
          : globalEnabled,
      identity: changed ? `effective:${projectEnabled}` : '',
      removable: true,
      toggle: !changed,
    });
    if (row) {
      if (changed) {
        const codexAgent = row.agents.find((entry) => entry.id === 'codex');
        codexAgent.toggle = false;
        codexAgent.reason =
          'This project reports a different effective state; Codex plugin changes are user-scoped.';
        row.projectOverride = true;
      }
      row.globalEnabled = globalEnabled;
      rows.push(row);
    }
  }
  return rows;
}

async function listClaude(ctx, scope) {
  const records = await jsonInventory(ctx, 'claude', scope, ['plugin', 'list', '--json']);
  const rows = [];
  for (const record of records) {
    const normalized = normalizeScope(record, scope);
    if (normalized.scope !== scope || record.installed === false || record.isInstalled === false)
      continue;
    const selector = selectorFor(record);
    const removable = record.installed !== false && record.isInstalled !== false;
    const row = makeRow(ctx, 'claude', scope, normalized.nativeScope, record, {
      selector,
      removable,
    });
    if (row) rows.push(row);
  }
  return rows;
}

async function listGrok(ctx, scope) {
  const inspectScope = scope === 'project' ? 'project' : 'global';
  const records = await jsonInventory(ctx, 'grok', inspectScope, ['inspect', '--json']);
  const installed = await jsonInventory(ctx, 'grok', scope, ['plugin', 'list', '--json']);
  const projectRecords = scope === 'global' && project(ctx)
    ? await jsonInventory(ctx, 'grok', 'project', ['inspect', '--json'])
    : [];
  const projectNames = new Set(
    projectRecords
      .filter((record) => grokInventoryScope(record)?.scope === 'project')
      .map((record) => record.name)
      .filter((name) => typeof name === 'string'),
  );
  const installedByName = new Map();
  const installedByRepo = new Map();
  for (const entry of installed) {
    if (typeof entry.name === 'string') {
      installedByName.set(entry.name, (installedByName.get(entry.name) || 0) + 1);
    }
    if (typeof entry.repo_key === 'string') {
      installedByRepo.set(entry.repo_key, (installedByRepo.get(entry.repo_key) || 0) + 1);
    }
  }
  const rows = [];
  for (const record of records) {
    const normalized = grokInventoryScope(record);
    if (!normalized) {
      warn(ctx, `Grok reported an unsupported plugin scope: ${record.scope || 'missing'}`);
      continue;
    }
    if (normalized.scope !== scope || record.installed === false || record.isInstalled === false)
      continue;
    const selector = String(record.name || '');
    const fullId = grokPluginId(record, normalized.nativeScope);
    if (!safeInventorySelector('grok', selector) || !fullId) continue;
    const pluginPath = canonicalDirectory(record.path || record.installPath || record.directory);
    const matchingInstalls = installed.filter((entry) => {
      if (entry.name !== selector) return false;
      const repoPath = canonicalDirectory(entry.path);
      return !!pluginPath && !!repoPath && inside(repoPath, pluginPath);
    });
    const install = matchingInstalls.length === 1 ? matchingInstalls[0] : null;
    const removable =
      scope === 'global' &&
      normalized.nativeScope === 'user' &&
      !!install &&
      installedByName.get(selector) === 1 &&
      typeof install.repo_key === 'string' &&
      installedByRepo.get(install.repo_key) === 1;
    const removalReason = scope === 'project'
      ? 'Grok does not expose native uninstall for project-local plugins.'
      : !install
        ? 'This Grok plugin is not uniquely registered in the native user install registry.'
        : installedByName.get(selector) !== 1
          ? 'Grok uninstall accepts plugin names, and the native registry has ambiguous matches.'
          : installedByRepo.get(install.repo_key) !== 1
            ? 'Grok uninstall removes every plugin from a source repository; selective removal is unavailable.'
            : undefined;
    const row = makeRow(ctx, 'grok', scope, normalized.nativeScope, {
      ...record,
      pluginId: fullId,
    }, {
      selector: fullId,
      identity: fullId,
      enabled: null,
      toggle: false,
      toggleReason:
        'Grok inspect reports plugin trust, not effective enablement; the native CLI inventory omits enablement.',
      ...(scope === 'global' && projectNames.has(selector) ? { projectOverride: true } : {}),
      removable,
      removalReason,
    });
    if (row) rows.push(row);
  }
  return rows;
}

function readDroidSettings(ctx, scope) {
  const directory = scope === 'global'
    ? path.join(home(ctx), '.factory')
    : path.join(project(ctx), '.factory');
  const baseFile = path.join(directory, 'settings.json');
  const localFile = path.join(directory, 'settings.local.json');
  let valid = true;
  const read = (file) => {
    try { return readJson(file); }
    catch (error) {
      warn(ctx, `Droid plugin settings could not be read at ${file}: ${error.message}`);
      valid = false;
      return {};
    }
  };
  const base = read(baseFile);
  const local = read(localFile);
  const values = Object.create(null);
  const localValues = Object.create(null);
  for (const [file, config, destination] of [
    [baseFile, base, values],
    [localFile, local, localValues],
  ]) {
    const entries = config.enabledPlugins;
    if (entries === undefined) continue;
    if (!entries || typeof entries !== 'object' || Array.isArray(entries)) {
      warn(ctx, `Droid plugin settings are invalid at ${file}: enabledPlugins must be an object`);
      valid = false;
      continue;
    }
    for (const [selector, enabled] of Object.entries(entries)) {
      if (typeof enabled !== 'boolean') {
        warn(ctx, `Droid plugin settings are invalid at ${file}: ${selector} must be a boolean`);
        valid = false;
      } else destination[selector] = enabled;
    }
  }
  Object.assign(values, localValues);
  return { baseFile, localFile, baseValues: values, localValues, valid };
}

function droidPluginState(scope, selector, record, user, projectSettings) {
  if (scope === 'global' && projectSettings && !projectSettings.valid)
    return { enabled: null, toggle: false, reason: 'Project Droid plugin settings are invalid; repair them before changing this plugin.' };
  if (scope === 'global' && projectSettings && Object.hasOwn(projectSettings.baseValues, selector))
    return { enabled: projectSettings.baseValues[selector], toggle: false, reason: 'A project Droid setting overrides this user plugin.' };
  if (scope === 'global') {
    if (!user.valid)
      return { enabled: null, toggle: false, reason: 'Droid plugin settings are invalid; repair them before changing this plugin.' };
    const enabled = Object.hasOwn(user.baseValues, selector)
      ? user.baseValues[selector]
      : (stateFor(record) ?? true);
    return { enabled, toggle: true };
  }
  if (!projectSettings.valid)
    return { enabled: null, toggle: false, reason: 'Project Droid plugin settings are invalid; repair them before changing this plugin.' };
  if (Object.hasOwn(projectSettings.baseValues, selector))
    return { enabled: projectSettings.baseValues[selector], toggle: true };
  if (!user.valid)
    return { enabled: null, toggle: false, reason: 'User Droid plugin settings are invalid; repair them before changing this plugin.' };
  if (Object.hasOwn(user.baseValues, selector))
    return { enabled: user.baseValues[selector], toggle: true };
  return { enabled: stateFor(record) ?? true, toggle: true };
}

async function listDroid(ctx, scope) {
  const nativeScope = scope === 'global' ? 'user' : 'project';
  const output = await run(
    ctx,
    'droid',
    ['plugin', 'list', '--scope', nativeScope],
    cwdFor(ctx, scope),
  );
  const text = String(output.stdout || '').trim();
  if (/^no plugins installed/i.test(text)) return [];
  let records;
  try {
    records = selectedRecords(parseJson(text, 'Droid'));
  } catch (_) {
    records = parseTextList(text);
  }
  const user = readDroidSettings(ctx, 'global');
  const projectSettings = project(ctx) ? readDroidSettings(ctx, 'project') : null;
  return records
    .map((record) => {
      if (record.installed === false || record.isInstalled === false) return null;
      const selector = selectorFor(record);
      const status = droidPluginState(scope, selector, record, user, projectSettings);
      return makeRow(ctx, 'droid', scope, nativeScope, record, {
        selector,
        enabled: status.enabled,
        toggle: status.toggle,
        toggleReason: status.reason,
        removable: true,
      });
    })
    .filter(Boolean);
}

function parseTextList(text) {
  const rows = [];
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.trim().replace(/^[-*]\s*/, '');
    if (
      !line ||
      /^(no plugins|plugins?:?|name\s+version|[-=─]+|installed plugins?)/i.test(line) ||
      /^(description|skills?|agents?|rules?|mcp|hooks?|marketplace|path|version)\s*:/i.test(line)
    )
      continue;
    const match = line.match(/^([^\s|]+)(.*)$/);
    if (!match || !/^[A-Za-z0-9][A-Za-z0-9._@/-]{0,255}$/.test(match[1])) continue;
    const status = match[2].toLowerCase();
    rows.push({
      pluginId: match[1],
      name: match[1].split('@')[0],
      enabled: /\b(enabled|active)\b/.test(status)
        ? true
        : /\b(disabled|inactive)\b/.test(status)
          ? false
          : null,
      installed: true,
    });
  }
  return rows;
}

async function listAntigravity(ctx) {
  const output = await run(ctx, 'antigravity', ['plugin', 'list'], home(ctx));
  let records;
  try {
    records = selectedRecords(parseJson(output.stdout, 'Antigravity'));
  } catch (_) {
    records = parseAntigravity(output.stdout);
  }
  return records
    .map((record) => makeRow(ctx, 'antigravity', 'global', 'user', record, { removable: true }))
    .filter(Boolean);
}

function openCodeConfigFiles(ctx, scope) {
  return common.openCodeConfigSources(ctx).filter((source) => source.scope === scope);
}

function openCodePluginValues(config) {
  const result = [];
  for (const key of ['plugin', 'plugins']) {
    const value = config[key];
    if (Array.isArray(value))
      for (const entry of value) {
        if (typeof entry === 'string') result.push({ selector: entry, configKey: key });
        else if (
          entry &&
          typeof entry === 'object' &&
          typeof (entry.name || entry.id || entry.package) === 'string'
        ) {
          result.push({ selector: entry.name || entry.id || entry.package, configKey: key, entry });
        }
      }
  }
  return result;
}

function opencodeDirectoryRecords(ctx, scope) {
  const root = pluginRoots(ctx, 'opencode', scope)[0];
  let entries;
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch (error) {
    if (error.code !== 'ENOENT') warn(ctx, `OpenCode plugins could not be read: ${error.message}`);
    return [];
  }
  return entries
    .filter((entry) => entry.isFile() && /\.(?:[cm]?js|tsx?)$/i.test(entry.name))
    .map((entry) => ({
      selector: path.basename(entry.name).replace(/\.[^.]+$/, ''),
      directory: root,
      pluginFile: path.join(root, entry.name),
      installed: true,
    }));
}

function listOpenCode(ctx, scope) {
  const rows = [];
  let inlineConfig = null;
  const inlineContent = common.runtimeEnv(ctx, 'OPENCODE_CONFIG_CONTENT');
  if (inlineContent) {
    try {
      inlineConfig = JSON.parse(inlineContent);
      if (!inlineConfig || typeof inlineConfig !== 'object' || Array.isArray(inlineConfig))
        throw new Error('Expected a JSON object');
    } catch (error) {
      warn(ctx, `OpenCode inline plugin config could not be read: ${error.message}`);
      inlineConfig = null;
    }
  }
  for (const source of openCodeConfigFiles(ctx, scope)) {
    const configPath = source.path;
    let config;
    try {
      config = readJson(configPath);
    } catch (error) {
      if (error.code !== 'ENOENT')
        warn(ctx, `OpenCode plugin config could not be read at ${configPath}: ${error.message}`);
      continue;
    }
    for (const item of openCodePluginValues(config).filter((entry) =>
      !inlineConfig || !Object.hasOwn(inlineConfig, entry.configKey))) {
      const record = {
        pluginId: item.selector,
        name: nameFromSelector(item.selector, 'opencode'),
        installed: true,
        enabled: true,
      };
      const row = makeRow(ctx, 'opencode', scope, scope === 'global' ? 'user' : 'project', record, {
        selector: item.selector,
        removable: true,
        identity: configPath,
        configPath,
        configKey: item.configKey,
      });
      if (row) rows.push(row);
    }
  }
  if (scope === 'global' && inlineConfig) {
    for (const item of openCodePluginValues(inlineConfig)) {
      const row = makeRow(ctx, 'opencode', scope, 'user', {
        pluginId: item.selector,
        name: nameFromSelector(item.selector, 'opencode'),
        installed: true,
        enabled: true,
      }, {
        selector: item.selector,
        removable: false,
        toggle: false,
        toggleReason: 'Configured through OPENCODE_CONFIG_CONTENT and cannot be changed from a file.',
        identity: 'OPENCODE_CONFIG_CONTENT',
        skipDirectoryLookup: true,
      });
      if (row) rows.push(row);
    }
  }
  for (const record of opencodeDirectoryRecords(ctx, scope)) {
    const row = makeRow(ctx, 'opencode', scope, scope === 'global' ? 'user' : 'project', record, {
      selector: record.selector,
      directory: null,
      removable: false,
      identity: record.pluginFile,
    });
    if (row) {
      row.path = record.pluginFile;
      row.agents.find((entry) => entry.id === 'opencode').reason =
        'Local plugin files have no supported removal or toggle command';
      rows.push(row);
    }
  }
  return rows;
}

async function list(ctx) {
  const jobs = [];
  if (agent(ctx, 'kimi'))
    warn(
      ctx,
      'Kimi plugins are only exposed through its interactive manager; this runtime has no confirmed noninteractive inventory or action API.',
    );
  if (agent(ctx, 'codex'))
    jobs.push(
      (async () => {
        try {
          return await listCodex(ctx);
        } catch (error) {
          warn(ctx, `Codex plugins could not be listed: ${error.message}`);
          return [];
        }
      })(),
    );
  for (const runtimeId of ['claude', 'grok', 'droid', 'opencode']) {
    if (!agent(ctx, runtimeId)) continue;
    for (const scope of PLUGINS[runtimeId].scopes)
      if (scope !== 'project' || project(ctx)) {
        jobs.push(
          (async () => {
            try {
              return runtimeId === 'opencode'
                ? listOpenCode(ctx, scope)
                : await (runtimeId === 'claude'
                    ? listClaude(ctx, scope)
                    : runtimeId === 'grok'
                      ? listGrok(ctx, scope)
                      : listDroid(ctx, scope));
            } catch (error) {
              warn(ctx, `${runtimeId} ${scope} plugins could not be listed: ${error.message}`);
              return [];
            }
          })(),
        );
      }
  }
  if (agent(ctx, 'antigravity'))
    jobs.push(
      (async () => {
        try {
          return await listAntigravity(ctx);
        } catch (error) {
          warn(ctx, `Antigravity plugins could not be listed: ${error.message}`);
          return [];
        }
      })(),
    );
  const values = await Promise.all(jobs);
  const seen = new Set();
  return values
    .flat()
    .filter((row) => {
      if (!row) return false;
      const key = `${row.id}:${row.path || ''}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .sort(
      (a, b) =>
        a.name.localeCompare(b.name) ||
        a.source.localeCompare(b.source) ||
        a.scope.localeCompare(b.scope),
    );
}

function validateSelector(source, runtimeId) {
  if (
    typeof source !== 'string' ||
    !source.trim() ||
    source.length > 512 ||
    /[\0\r\n]/.test(source)
  )
    throw new Error('Choose a native plugin selector');
  const selector = source.trim();
  if (selector.startsWith('-')) throw new Error('Plugin selectors cannot start with an option');
  if (runtimeId === 'opencode') {
    if (
      !/^(?:@[A-Za-z0-9_.-]+\/)?[A-Za-z0-9][A-Za-z0-9._-]*(?:@[A-Za-z0-9*^~<>=|./-]+)?$/.test(
        selector,
      )
    )
      throw new Error('Enter an npm plugin package name and optional version');
    return selector;
  }
  if (runtimeId === 'antigravity' && path.isAbsolute(selector)) return selector;
  if (runtimeId === 'antigravity' && /^https:\/\//i.test(selector)) {
    const url = new URL(selector);
    if (
      url.hostname !== 'github.com' ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      (url.port && url.port !== '443') ||
      !/^\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\.git)?\/?$/.test(url.pathname)
    )
      throw new Error('Use a public GitHub HTTPS plugin source without credentials');
    return selector;
  }
  if (runtimeId === 'grok' && grokDirectSource(selector)) return selector;
  if (
    runtimeId === 'grok' &&
    /^(?:cli|config|project|user)\/[a-f0-9]{8}\//.test(selector)
  )
    throw new Error('Choose a Grok plugin source, not a scoped inventory ID');
  if (!safeInventorySelector(runtimeId, selector) || selector.includes('..'))
    throw new Error('Enter a valid native plugin selector');
  return selector;
}

function adapterPreviewArgs(runtimeId) {
  if (runtimeId === 'codex') return ['plugin', 'list', '--json'];
  if (runtimeId === 'claude') return ['plugin', 'list', '--available', '--json'];
  if (runtimeId === 'grok') return ['plugin', 'list', '--available', '--json'];
  return null;
}

function checkInstallScope(runtimeId, scope) {
  if (runtimeId === 'grok' && scope !== 'global')
    throw new Error('Grok installs are user-scoped; project installation is not supported');
}

async function preview(ctx, args = {}) {
  const runtimeId = args.agent;
  checkAgent(ctx, runtimeId);
  const runtime = PLUGINS[runtimeId];
  const scope = args.scope;
  checkScope(ctx, runtime, scope);
  checkInstallScope(runtimeId, scope);
  const selector = validateSelector(args.source, runtimeId);
  const argv = adapterPreviewArgs(runtimeId);
  if (argv) {
    let records;
    if (runtimeId === 'codex') {
      const output = await run(ctx, runtimeId, argv, cwdFor(ctx, scope));
      records = selectedRecords(parseJson(output.stdout, runtimeId), 'available');
    } else records = await jsonInventory(ctx, runtimeId, scope, argv, 'available');
    const item = records.find((record) => selectorFor(record) === selector);
    if (!item && runtimeId === 'grok' && grokDirectSource(selector))
      return {
        ok: true,
        items: [{
          name: grokSourceLabel(selector),
          description: 'The native runtime will resolve this source; package metadata is not available until installation.',
          selector,
          components: { metadataAvailable: false },
        }],
      };
    if (!item)
      throw new Error(
        `The native ${runtimeId} catalogue did not return that plugin; check the selector and marketplace`,
      );
    const row = makeRow(ctx, runtimeId, scope, scope === 'global' ? 'user' : 'project', item, {
      selector,
      removable: false,
    });
    return {
      ok: true,
      items: [
        {
          name: row?.name || item.name || selector,
          description: row?.description || item.description || '',
          selector,
          components: row?.components || { metadataAvailable: false },
        },
      ],
    };
  }
  const installable = ['droid', 'opencode', 'antigravity'].includes(runtimeId);
  if (!installable) throw new Error(`${runtimeId} does not expose a plugin catalogue for preview`);
  return {
    ok: true,
    items: [
      {
        name: nameFromSelector(selector, runtimeId),
        description:
          'The native runtime does not expose preview metadata; installation will use its own plugin manager.',
        selector,
        components: { metadataAvailable: false },
      },
    ],
  };
}

async function resolve(ctx, id, runtimeId) {
  if (typeof id !== 'string' || !/^plugin-[a-f0-9]{32}$/.test(id))
    throw new Error('A plugin selection is required');
  const rows = await list(ctx);
  const row = rows.find((entry) => entry.id === id);
  if (!row) throw new Error('This plugin is no longer installed; refresh the list');
  if (runtimeId && row.runtimeId !== runtimeId)
    throw new Error('The selected plugin belongs to another runtime');
  return row;
}

async function read(ctx, args = {}) {
  const row = await resolve(ctx, args.id, args.agent);
  return {
    ok: true,
    item: row,
    components: row.components,
    componentGroups: row.componentGroups,
    bundledSkills: row.bundledSkills,
  };
}

function scopeOf(row) {
  return row.scope;
}

async function install(ctx, args = {}) {
  const runtimeId = args.agent;
  checkAgent(ctx, runtimeId);
  const runtime = PLUGINS[runtimeId];
  const scope = args.scope;
  checkScope(ctx, runtime, scope);
  checkInstallScope(runtimeId, scope);
  const selector = validateSelector(args.source, runtimeId);
  if (runtimeId === 'codex' && scope !== 'global')
    throw new Error(
      'Codex plugin installation is user-scoped; project installation is not supported',
    );
  if (runtimeId === 'antigravity' && scope !== 'global')
    throw new Error('Antigravity plugins are user-scoped');
  if (runtimeId === 'grok' && args.trust !== true)
    throw new Error('Grok requires explicit plugin trust before installation');
  if (runtimeId === 'claude')
    return run(
      ctx,
      runtimeId,
      ['plugin', 'install', selector, '--scope', scope === 'global' ? 'user' : 'project'],
      cwdFor(ctx, scope),
    ).then(() => ({ ok: true }));
  if (runtimeId === 'codex')
    return run(ctx, runtimeId, ['plugin', 'add', selector], home(ctx)).then(() => ({ ok: true }));
  if (runtimeId === 'grok')
    return run(ctx, runtimeId, ['plugin', 'install', selector, '--trust'], cwdFor(ctx, scope)).then(
      () => ({ ok: true }),
    );
  if (runtimeId === 'droid')
    return run(
      ctx,
      runtimeId,
      ['plugin', 'install', selector, '--scope', scope === 'global' ? 'user' : 'project'],
      cwdFor(ctx, scope),
    ).then(() => ({ ok: true }));
  if (runtimeId === 'antigravity')
    return run(ctx, runtimeId, ['plugin', 'install', selector], home(ctx)).then(() => ({
      ok: true,
    }));
  const argv = ['plugin', selector];
  if (scope === 'global') argv.push('--global');
  await run(ctx, runtimeId, argv, cwdFor(ctx, scope));
  return { ok: true };
}

async function remove(ctx, args = {}) {
  const row = await resolve(ctx, args.id, args.agent);
  const runtimeId = row.runtimeId;
  const runtime = PLUGINS[runtimeId];
  const scope = scopeOf(row);
  if (args.scope !== undefined && args.scope !== scope)
    throw new Error('The selected plugin is in a different scope');
  checkScope(ctx, runtime, scope);
  if (!row.removable)
    throw new Error(
      row.policyControlled
        ? 'This plugin is managed by runtime policy'
        : (row.removalReason || 'This plugin has no supported removal action'),
    );
  if (runtimeId === 'codex')
    await run(ctx, runtimeId, ['plugin', 'remove', row.selector], home(ctx));
  else if (runtimeId === 'claude')
    await run(
      ctx,
      runtimeId,
      ['plugin', 'uninstall', row.selector, '--scope', row.nativeScope, '--keep-data'],
      cwdFor(ctx, scope),
    );
  else if (runtimeId === 'antigravity')
    await run(ctx, runtimeId, ['plugin', 'uninstall', row.selector], home(ctx));
  else if (runtimeId === 'grok')
    await run(
      ctx,
      runtimeId,
      ['plugin', 'uninstall', nameFromSelector(row.selector, 'grok'), '--confirm'],
      cwdFor(ctx, scope),
    );
  else if (runtimeId === 'droid')
    await run(
      ctx,
      runtimeId,
      ['plugin', 'uninstall', row.selector, '--scope', row.nativeScope],
      cwdFor(ctx, scope),
    );
  else if (runtimeId === 'opencode') {
    const configPath = row.configPath;
    if (!configPath || !row.configKey)
      throw new Error('This local OpenCode plugin has no removable config registration');
    updateJson(configPath, (config) => {
      const entries = config[row.configKey];
      if (!Array.isArray(entries))
        throw new Error('The OpenCode plugin registration changed; refresh the list');
      const index = entries.findIndex(
        (entry) =>
          entry === row.selector ||
          (entry &&
            typeof entry === 'object' &&
            (entry.name || entry.id || entry.package) === row.selector),
      );
      if (index < 0) throw new Error('The OpenCode plugin registration changed; refresh the list');
      entries.splice(index, 1);
      return config;
    });
  }
  return { ok: true };
}

async function codexProjectOverride(ctx, row) {
  if (!project(ctx)) return false;
  try {
    const global = await jsonInventory(ctx, 'codex', 'global', ['plugin', 'list', '--json']);
    const effective = await jsonInventory(ctx, 'codex', 'project', ['plugin', 'list', '--json']);
    const globalRecord = global.find((item) => codexSelector(item) === row.selector);
    const projectRecord = effective.find((item) => codexSelector(item) === row.selector);
    return (
      !!globalRecord &&
      !!projectRecord &&
      stateFor(globalRecord) !== null &&
      stateFor(projectRecord) !== null &&
      stateFor(globalRecord) !== stateFor(projectRecord)
    );
  } catch (error) {
    warn(ctx, `Codex project plugin status could not be checked: ${error.message}`);
    return false;
  }
}

async function setEnabled(ctx, args = {}) {
  if (typeof args.enabled !== 'boolean') throw new Error('Choose an enabled state');
  const row = await resolve(ctx, args.id, args.agent);
  const runtimeId = row.runtimeId;
  const scope = scopeOf(row);
  if (args.scope !== undefined && args.scope !== scope)
    throw new Error('The selected plugin is in a different scope');
  checkScope(ctx, PLUGINS[runtimeId], scope);
  if (row.policyControlled) throw new Error('This plugin is managed by runtime policy');
  if (runtimeId === 'codex') {
    if (scope !== 'global')
      throw new Error(
        'Codex plugin enable state is user-scoped; project changes are not supported',
      );
    if (await codexProjectOverride(ctx, row))
      throw new Error(
        'Codex reports a different project-effective state; project plugin configuration cannot be changed here',
      );
    const key = row.pluginId || row.selector;
    if (!/^[A-Za-z0-9@._/-]+$/.test(key))
      throw new Error('Codex returned an unsafe plugin identifier');
    const quoted = key.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    if (typeof ctx.rpc !== 'function') throw new Error('Codex configuration API is unavailable');
    const result = await ctx.rpc(
      'config/value/write',
      {
        keyPath: `plugins."${quoted}".enabled`,
        value: args.enabled,
        mergeStrategy: 'upsert',
      },
      { cwd: home(ctx) },
    );
    const status = String(result?.status || '');
    if (status === 'okOverridden')
      throw new Error(
        result.overriddenMetadata?.message ||
          'Codex saved the user setting, but a higher-priority configuration overrides the effective plugin state',
      );
    if (status !== 'ok')
      throw new Error(result?.message || 'Codex did not confirm the plugin setting change');
  } else if (runtimeId === 'claude') {
    await run(
      ctx,
      runtimeId,
      ['plugin', args.enabled ? 'enable' : 'disable', row.selector, '--scope', row.nativeScope],
      cwdFor(ctx, scope),
    );
  } else if (runtimeId === 'antigravity') {
    await run(
      ctx,
      runtimeId,
      ['plugin', args.enabled ? 'enable' : 'disable', row.selector],
      home(ctx),
    );
  } else if (runtimeId === 'grok') {
    const status = row.agents.find((entry) => entry.id === runtimeId);
    if (!status?.toggle)
      throw new Error(status?.reason || 'Grok has no verified effective plugin toggle here');
    await run(
      ctx,
      runtimeId,
      ['plugin', args.enabled ? 'enable' : 'disable', nameFromSelector(row.selector, 'grok')],
      cwdFor(ctx, scope),
    );
  } else if (runtimeId === 'droid') {
    const runtimeStatus = row.agents.find((entry) => entry.id === runtimeId);
    if (!runtimeStatus?.toggle)
      throw new Error(runtimeStatus?.reason || 'This plugin has no supported toggle in the current scope');
    const settings = readDroidSettings(ctx, scope);
    if (!settings.valid) throw new Error('Droid plugin settings are invalid; repair them before changing this plugin');
    const file = Object.hasOwn(settings.localValues, row.selector) ? settings.localFile : settings.baseFile;
    updateJson(file, (config) => {
      if (config.enabledPlugins !== undefined &&
        (!config.enabledPlugins || typeof config.enabledPlugins !== 'object' || Array.isArray(config.enabledPlugins)))
        throw new Error('Droid enabledPlugins must be an object; no change was made');
      if (!config.enabledPlugins)
        config.enabledPlugins = {};
      config.enabledPlugins[row.selector] = args.enabled;
      return config;
    });
  } else {
    throw new Error('OpenCode does not provide a supported per-plugin enable or disable setting');
  }
  return { ok: true };
}

module.exports = { list, read, preview, install, remove, setEnabled };
