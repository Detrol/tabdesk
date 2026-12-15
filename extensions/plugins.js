const fs = require('fs');
const os = require('os');
const path = require('path');
const common = require('./common');

const { idFor, inside, readJson, updateJson, resolveExtensionContext } = common;
const MAX_MANIFEST_BYTES = 1024 * 1024;
const DEFAULT_INVENTORY_SELECTOR =
  /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}(?:@[A-Za-z0-9][A-Za-z0-9._-]{0,127})?$/;

function extOf(ctx) {
  return resolveExtensionContext(ctx);
}

function withExt(ctx) {
  if (!ctx || ctx.ext) return ctx;
  return { ...ctx, ext: resolveExtensionContext(ctx) };
}

function home(ctx) {
  const ext = extOf(ctx);
  return path.resolve(ext.homeDir || ctx.home || os.homedir());
}

function project(ctx) {
  return ctx.projectPath ? path.resolve(ctx.projectPath) : null;
}

function pluginDriver(ctx, id) {
  const driver = extOf(ctx).driverById(id);
  return driver && driver.plugins ? driver : null;
}

function isPluginCapable(ext, agentEntry) {
  if (!agentEntry) return false;
  if (agentEntry.capabilities && typeof agentEntry.capabilities.plugins === 'boolean') {
    return agentEntry.capabilities.plugins;
  }
  return Boolean(ext.driverById(agentEntry.id)?.plugins);
}

function pluginAgents(ctx) {
  const ext = extOf(ctx);
  return (ctx.agents || []).filter((entry) => isPluginCapable(ext, entry));
}

function warn(ctx, message) {
  if (Array.isArray(ctx.warnings) && !ctx.warnings.includes(message)) ctx.warnings.push(message);
}

function agent(ctx, id) {
  return (ctx.agents || []).find((item) => item.id === id);
}

function checkAgent(ctx, id) {
  const driver = pluginDriver(ctx, id);
  if (!driver || !agent(ctx, id)) throw new Error('This runtime has no supported plugin manager');
  return driver;
}

function checkScope(ctx, runtime, scope) {
  if (!['global', 'project'].includes(scope)) throw new Error('Choose a global or project scope');
  if (scope === 'project' && !project(ctx)) throw new Error('Choose an admitted project first');
  if (!runtime.scopes.includes(scope)) {
    throw new Error(
      `${scope === 'global' ? 'Global' : 'Project'} plugins are not supported by this runtime`,
    );
  }
}

function cwdFor(ctx, scope) {
  return scope === 'project' ? project(ctx) : home(ctx);
}

async function run(ctx, runtimeId, argv, cwd) {
  const driver = pluginDriver(ctx, runtimeId);
  if (!driver) throw new Error('This runtime has no supported plugin manager');
  return ctx.run(driver.plugins.bin, argv, { cwd: cwd || home(ctx), timeout: 30000 });
}

function parseJson(text, label) {
  try {
    return JSON.parse(String(text || '').trim() || '[]');
  } catch (_) {
    throw new Error(`${label} returned invalid plugin data`);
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
    if (Array.isArray(entry) || (entry && typeof entry === 'object')) {
      output.push(...flattenPluginRecords(entry, key));
    }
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
  if (Array.isArray(parsed.plugins)) {
    return flattenPluginRecords(parsed.plugins).filter(
      (item) => item.installed !== false && item.isInstalled !== false,
    );
  }
  if (parsed.installedPlugins && typeof parsed.installedPlugins === 'object') {
    return flattenPluginRecords(parsed.installedPlugins);
  }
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
  if (['user', 'global'].includes(native)) {
    return { scope: 'global', nativeScope: native || 'user' };
  }
  if (['project', 'local', 'repo', 'repository', 'workspace'].includes(native)) {
    return { scope: 'project', nativeScope: native || 'project' };
  }
  if (native === 'cli') return { scope: 'global', nativeScope: native };
  if (native === 'config') return { scope: fallback, nativeScope: native };
  return { scope: fallback, nativeScope: fallback === 'global' ? 'user' : 'project' };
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
  ) {
    return true;
  }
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

function safeInventorySelector(driver, selector) {
  if (driver?.plugins && typeof driver.plugins.isSafeInventorySelector === 'function') {
    return Boolean(driver.plugins.isSafeInventorySelector(selector));
  }
  return DEFAULT_INVENTORY_SELECTOR.test(selector);
}

function nameFromSelector(driver, selector) {
  if (driver?.plugins && typeof driver.plugins.nameFromSelector === 'function') {
    return driver.plugins.nameFromSelector(selector);
  }
  return selector.split('@')[0];
}

function selectorKey(runtimeId, scope, nativeScope, selector, extra = '') {
  return `${runtimeId}:${scope}:${nativeScope}:${selector}:${extra}`;
}

function pluginRoots(ctx, runtimeId, scope) {
  const driver = pluginDriver(ctx, runtimeId);
  if (!driver) return [];
  return driver.plugins.roots(scope, project(ctx));
}

function trustedPluginDir(ctx, driver, scope, rawPath, selector) {
  const roots = pluginRoots(ctx, driver.id, scope).map((value) => path.resolve(value));
  if (rawPath && typeof rawPath === 'string') {
    const candidate = path.resolve(scope === 'project' ? project(ctx) : home(ctx), rawPath);
    for (const root of roots) {
      if (!inside(root, candidate)) continue;
      try {
        const realRoot = fs.realpathSync(root);
        const realCandidate = fs.realpathSync(candidate);
        if (inside(realRoot, realCandidate) && fs.statSync(realCandidate).isDirectory()) {
          return realCandidate;
        }
      } catch (_) {
        /* The native record can outlive its files; retain inventory without a path. */
      }
    }
  }
  const baseName = nameFromSelector(driver, selector);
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

function readManifest(driver, directory) {
  if (!directory) return null;
  const declared = (driver && driver.plugins && driver.plugins.manifestFiles) || [];
  const files = [...declared, 'plugin.json', 'manifest.json', 'package.json'].filter(
    (file, index, all) => all.indexOf(file) === index,
  );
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
  if (typeof manifest?.skills === 'string') {
    candidates.push(path.resolve(directory, manifest.skills));
  }
  if (Array.isArray(manifest?.skills)) {
    for (const entry of manifest.skills) {
      if (typeof entry === 'string') candidates.push(path.resolve(directory, entry));
    }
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
      if (entry.isDirectory() && !entry.isSymbolicLink()) {
        scan(path.join(folder, entry.name), depth + 1);
      }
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
    if (Array.isArray(value)) {
      result[field].push(
        ...value
          .map((item) => (typeof item === 'string' ? path.basename(item) : item?.name))
          .filter(Boolean),
      );
    } else if (value && typeof value === 'object') {
      result[field].push(...Object.keys(value));
    }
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
        if (file === 'mcp_config.json') {
          add('mcpServers', value.mcpServers || value.mcp_servers || value);
        } else {
          add('hooks', value.hooks || value);
        }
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

function makeRow(ctx, driver, scope, nativeScope, record, extra = {}) {
  const runtimeId = driver.id;
  const selector = extra.selector || selectorFor(record);
  if (!selector || !safeInventorySelector(driver, selector)) return null;
  const key = selectorKey(runtimeId, scope, nativeScope, selector, extra.identity || '');
  const directory = extra.skipDirectoryLookup
    ? null
    : extra.directory ||
      trustedPluginDir(
        ctx,
        driver,
        scope,
        record.installPath || record.path || record.directory,
        selector,
      );
  const manifestRecord = readManifest(driver, directory);
  const manifest = manifestRecord?.value || {};
  const skills = bundledSkills(directory, manifest);
  const groups = componentGroups(manifest, directory, skills);
  const components = componentList(groups);
  const locked = policyLocked(record);
  const enabled = extra.enabled !== undefined ? extra.enabled : stateFor(record);
  const toggleSupported = Boolean(driver.plugins && driver.plugins.toggleSupported);
  const toggle = toggleSupported && !locked && enabled !== null && extra.toggle !== false;
  const agents = pluginAgents(ctx).map(({ id, label }) =>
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
                  : extra.toggleReason ||
                    (toggleSupported
                      ? 'The runtime did not report plugin state'
                      : 'This runtime has no confirmed plugin toggle'),
              }
            : {}),
        }
      : { id, label: label || id, enabled: null, toggle: false, reason: 'not-installed' },
  );
  const rawPolicy = record.policy;
  const name = record.name || manifest.name || nameFromSelector(driver, selector);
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
    removable: Boolean(extra.removable) && !locked,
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

function createPluginHelpers(ctx, driver) {
  const runtimeId = driver.id;
  const rpc = typeof ctx.rpcFor === 'function' ? ctx.rpcFor(driver) : ctx.rpc;
  return {
    home: home(ctx),
    project: project(ctx),
    env: extOf(ctx).env || {},
    homeDir: driver.homeDir,
    label: driver.label,
    cwdFor: (scope) => cwdFor(ctx, scope),
    roots: (scope) => pluginRoots(ctx, runtimeId, scope),
    run: (argv, cwd) => run(ctx, runtimeId, argv, cwd),
    rpc,
    jsonInventory: (scope, argv, mode = 'installed') =>
      jsonInventory(ctx, runtimeId, scope, argv, mode),
    parseJson: (text, label = runtimeId) => parseJson(text, label),
    selectedRecords,
    selectorFor,
    normalizeScope,
    stateFor,
    makeRow: (scope, nativeScope, record, extra = {}) =>
      makeRow(ctx, driver, scope, nativeScope, record, extra),
    warn: (message) => warn(ctx, message),
    inside,
    readJson,
    updateJson,
  };
}

async function list(rawCtx) {
  const ctx = withExt(rawCtx);
  const ext = extOf(ctx);
  const jobs = [];
  for (const installed of ctx.agents || []) {
    const driver = ext.driverById(installed.id);
    if (!driver) continue;
    if (!driver.plugins) {
      if (driver.pluginUnavailableWarning) warn(ctx, driver.pluginUnavailableWarning);
      continue;
    }
    if (typeof driver.plugins.list !== 'function') continue;
    for (const scope of driver.plugins.scopes) {
      if (scope === 'project' && !project(ctx)) continue;
      jobs.push(
        (async () => {
          try {
            return await driver.plugins.list(createPluginHelpers(ctx, driver), scope);
          } catch (error) {
            const label =
              driver.plugins.scopes.length === 1
                ? `${driver.label} plugins`
                : `${driver.id} ${scope} plugins`;
            warn(ctx, `${label} could not be listed: ${error.message}`);
            return [];
          }
        })(),
      );
    }
  }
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

function validateSelector(driver, source) {
  if (
    typeof source !== 'string' ||
    !source.trim() ||
    source.length > 512 ||
    /[\0\r\n]/.test(source)
  ) {
    throw new Error('Choose a native plugin selector');
  }
  const selector = source.trim();
  if (selector.startsWith('-')) throw new Error('Plugin selectors cannot start with an option');
  const defaultValidate = (candidate) => {
    if (!safeInventorySelector(driver, candidate) || candidate.includes('..')) {
      throw new Error('Enter a valid native plugin selector');
    }
    return candidate;
  };
  if (driver.plugins && typeof driver.plugins.validateSelector === 'function') {
    return driver.plugins.validateSelector(selector, defaultValidate);
  }
  return defaultValidate(selector);
}

function checkInstallScope(driver, scope) {
  if (!driver.plugins.installScopes.includes(scope)) {
    throw new Error(
      driver.plugins.installScopeError ||
        `${scope === 'global' ? 'Global' : 'Project'} plugin installation is not supported by ${driver.label}`,
    );
  }
}

async function preview(rawCtx, args = {}) {
  const ctx = withExt(rawCtx);
  const runtimeId = args.agent;
  const driver = checkAgent(ctx, runtimeId);
  const runtime = driver.plugins;
  const scope = args.scope;
  checkScope(ctx, runtime, scope);
  checkInstallScope(driver, scope);
  const selector = validateSelector(driver, args.source);
  if (typeof runtime.preview === 'function') {
    return runtime.preview(createPluginHelpers(ctx, driver), { scope, selector });
  }
  const argv = runtime.previewArgs;
  if (argv) {
    const records = await jsonInventory(ctx, runtimeId, scope, argv, 'available');
    const item = records.find((record) => selectorFor(record) === selector);
    if (!item) {
      throw new Error(
        `The native ${runtimeId} catalogue did not return that plugin; check the selector and marketplace`,
      );
    }
    const row = makeRow(ctx, driver, scope, scope === 'global' ? 'user' : 'project', item, {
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
  if (!runtime.installableWithoutCatalogue) {
    throw new Error(`${runtimeId} does not expose a plugin catalogue for preview`);
  }
  return {
    ok: true,
    items: [
      {
        name: nameFromSelector(driver, selector),
        description:
          'The native runtime does not expose preview metadata; installation will use its own plugin manager.',
        selector,
        components: { metadataAvailable: false },
      },
    ],
  };
}

async function resolve(ctx, id, runtimeId) {
  if (typeof id !== 'string' || !/^plugin-[a-f0-9]{32}$/.test(id)) {
    throw new Error('A plugin selection is required');
  }
  const rows = await list(ctx);
  const row = rows.find((entry) => entry.id === id);
  if (!row) throw new Error('This plugin is no longer installed; refresh the list');
  if (runtimeId && row.runtimeId !== runtimeId) {
    throw new Error('The selected plugin belongs to another runtime');
  }
  return row;
}

async function read(rawCtx, args = {}) {
  const ctx = withExt(rawCtx);
  const row = await resolve(ctx, args.id, args.agent);
  return {
    ok: true,
    item: row,
    components: row.components,
    componentGroups: row.componentGroups,
    bundledSkills: row.bundledSkills,
  };
}

async function install(rawCtx, args = {}) {
  const ctx = withExt(rawCtx);
  const runtimeId = args.agent;
  const driver = checkAgent(ctx, runtimeId);
  const runtime = driver.plugins;
  const scope = args.scope;
  checkScope(ctx, runtime, scope);
  checkInstallScope(driver, scope);
  const selector = validateSelector(driver, args.source);
  if (runtime.requiresTrust && args.trust !== true) {
    throw new Error(`${driver.label} requires explicit plugin trust before installation`);
  }
  if (typeof runtime.install !== 'function') {
    throw new Error(`${driver.label} has no supported plugin installation action`);
  }
  await runtime.install(createPluginHelpers(ctx, driver), { scope, selector });
  return { ok: true };
}

async function remove(rawCtx, args = {}) {
  const ctx = withExt(rawCtx);
  const row = await resolve(ctx, args.id, args.agent);
  const runtimeId = row.runtimeId;
  const driver = checkAgent(ctx, runtimeId);
  const runtime = driver.plugins;
  const scope = row.scope;
  if (args.scope !== undefined && args.scope !== scope) {
    throw new Error('The selected plugin is in a different scope');
  }
  checkScope(ctx, runtime, scope);
  if (!row.removable) {
    throw new Error(
      row.policyControlled
        ? 'This plugin is managed by runtime policy'
        : row.removalReason || 'This plugin has no supported removal action',
    );
  }
  if (typeof runtime.remove !== 'function') {
    throw new Error(`${driver.label} has no supported plugin removal action`);
  }
  await runtime.remove(createPluginHelpers(ctx, driver), { row, scope });
  return { ok: true };
}

async function setEnabled(rawCtx, args = {}) {
  const ctx = withExt(rawCtx);
  if (typeof args.enabled !== 'boolean') throw new Error('Choose an enabled state');
  const row = await resolve(ctx, args.id, args.agent);
  const runtimeId = row.runtimeId;
  const driver = checkAgent(ctx, runtimeId);
  const scope = row.scope;
  if (args.scope !== undefined && args.scope !== scope) {
    throw new Error('The selected plugin is in a different scope');
  }
  checkScope(ctx, driver.plugins, scope);
  if (row.policyControlled) throw new Error('This plugin is managed by runtime policy');
  if (typeof driver.plugins.setEnabled !== 'function') {
    throw new Error(
      `${driver.label} does not provide a supported per-plugin enable or disable setting`,
    );
  }
  await driver.plugins.setEnabled(createPluginHelpers(ctx, driver), {
    row,
    scope,
    enabled: args.enabled,
  });
  return { ok: true };
}

module.exports = { list, read, preview, install, remove, setEnabled };
