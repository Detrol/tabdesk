const crypto = require('crypto');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const toml = require('smol-toml');
const kit = require('../kit');
const quotaKit = require('../quota-kit');
const sessionsKit = require('../sessions-kit');

const GROK_MAX_FILES = 40;

function readTomlConfig(file) {
  const text = kit.readText(file);
  if (text == null || !text.trim()) return {};
  return toml.parse(text);
}

const EFFORT_LEVELS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const EFFORT_CHOICES = [kit.DEFAULT_CHOICE, ...EFFORT_LEVELS.map((id) => kit.optionChoice(id))];

function homeDir(ctx) {
  return kit.resolveEnvDir(ctx, 'GROK_HOME', '.grok');
}

function configFile(ctx) {
  return path.join(homeDir(ctx), 'config.toml');
}

async function discoverModels(ctx) {
  const cacheKey = `grok:model:${homeDir(ctx)}`;
  const hit = ctx.choiceCache.get(cacheKey, ctx.clock);
  if (hit) return hit;

  const res = await ctx.execCli('grok', ['models'], { timeout: 8000 });
  const models =
    res.ok && res.stdout ? kit.parseBulletModels(res.stdout).map((id) => kit.optionChoice(id)) : [];
  const choices = [kit.DEFAULT_MODEL_CHOICE, ...models];
  return ctx.choiceCache.set(cacheKey, choices, ctx.clock);
}

async function parseGrokUpdatesUsage(file, dayKey) {
  const days = {};
  let activeRole = null;
  let assistantTurns = 0;

  await quotaKit.streamJsonLines(file, (line) => {
    if (!line.startsWith('{')) return;
    let rec;
    try {
      rec = JSON.parse(line);
    } catch (_) {
      return;
    }
    const update = rec && rec.params && rec.params.update;
    if (!update || typeof update !== 'object') return;
    if (update.sessionUpdate === 'agent_message_chunk') {
      if (activeRole !== 'assistant') {
        activeRole = 'assistant';
        assistantTurns += 1;
      }
    } else if (
      update.sessionUpdate === 'user_message_chunk' ||
      update.sessionUpdate === 'tool_call'
    ) {
      activeRole = update.sessionUpdate === 'user_message_chunk' ? 'user' : null;
    }
  });

  if (dayKey) {
    quotaKit.addDayBucket(days, dayKey, 0, assistantTurns, 1);
  }
  return days;
}

async function collectGrokLocalUsage(ctx, fileCache) {
  const sessionsDir = path.join(homeDir(ctx), 'sessions');
  const summaryFiles = quotaKit.walkFiles(sessionsDir, (_full, name) => name === 'summary.json');
  const combined = {};
  const fallbackMs = kit.nowOf(ctx.clock);

  for (const summaryFile of summaryFiles) {
    const summary = kit.readJson(summaryFile);
    if (!summary || typeof summary !== 'object') continue;
    if (summary.session_kind === 'subagent') continue;

    let sumStat = null;
    try {
      sumStat = fs.statSync(summaryFile);
    } catch (_) {
      sumStat = null;
    }
    const ts = quotaKit.normalizeTimestampMs(
      summary.updated_at || summary.last_active_at || summary.created_at,
      (sumStat && sumStat.mtimeMs) || fallbackMs,
    );
    const dayKey = quotaKit.localDay(ts);
    const updatesFile = path.join(path.dirname(summaryFile), 'updates.jsonl');

    let upStat = null;
    try {
      upStat = fs.statSync(updatesFile);
    } catch (_) {
      upStat = null;
    }
    if (upStat && upStat.isFile()) {
      const days = await fileCache.read(updatesFile, upStat, () =>
        parseGrokUpdatesUsage(updatesFile, dayKey),
      );
      quotaKit.mergeDayMaps(combined, days);
    } else if (dayKey) {
      quotaKit.addDayBucket(combined, dayKey, 0, 0, 1);
    }
  }
  return combined;
}

function sessionsRoot(ctx) {
  return path.join(homeDir(ctx), 'sessions');
}

function grokGroupDirs(ctx, spellings) {
  const base = sessionsRoot(ctx);
  const out = [];
  let needsMarkerScan = false;
  for (const spelling of spellings) {
    const name = encodeURIComponent(spelling);
    needsMarkerScan ||= Buffer.byteLength(name) > 255;
    const dir = path.join(base, name);
    try {
      if (fs.statSync(dir).isDirectory()) out.push(dir);
    } catch (_) {
      /* absent */
    }
  }
  if (!needsMarkerScan) return [...new Set(out)];

  let entries;
  try {
    entries = fs.readdirSync(base, { withFileTypes: true });
  } catch (_) {
    return [...new Set(out)];
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(base, entry.name);
    if (out.includes(dir)) continue;
    try {
      const owner = fs.readFileSync(path.join(dir, '.cwd'), 'utf8').replace(/\r?\n$/, '');
      if (spellings.includes(owner)) out.push(dir);
    } catch (_) {
      /* not an overlong group */
    }
  }
  return [...new Set(out)];
}

function findGrokSessionDir(ctx, spellings, sessionId) {
  const base = sessionsRoot(ctx);
  for (const group of grokGroupDirs(ctx, spellings)) {
    const dir = path.join(group, sessionId);
    const summaryFile = path.join(dir, 'summary.json');
    if (!sessionsKit.isFileInsideDir(base, summaryFile)) continue;
    const summary = kit.readJson(summaryFile);
    if (summary && summary.session_kind === 'subagent') continue;
    if (
      summary &&
      summary.info &&
      summary.info.id === sessionId &&
      spellings.includes(summary.info.cwd)
    ) {
      return dir;
    }
  }
  return null;
}

async function listGrokSessions(ctx, cwd) {
  const spellings = kit.spellingsOf(cwd);
  const candidates = [];
  for (const group of grokGroupDirs(ctx, spellings)) {
    let entries;
    try {
      entries = await fsp.readdir(group, { withFileTypes: true });
    } catch (_) {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || !kit.SAFE_SESSION_ID.test(entry.name)) continue;
      const file = path.join(group, entry.name, 'summary.json');
      const st = await fsp.stat(file).catch(() => null);
      if (st && st.isFile()) candidates.push({ id: entry.name, file, st });
    }
  }
  candidates.sort((a, b) => b.st.mtimeMs - a.st.mtimeMs);

  const out = [];
  const seen = new Set();
  for (const { id, file, st } of candidates.slice(0, GROK_MAX_FILES)) {
    if (seen.has(id)) continue;
    let summary;
    try {
      summary = JSON.parse(await fsp.readFile(file, 'utf8'));
    } catch (_) {
      continue;
    }
    if (
      !summary ||
      summary.session_kind === 'subagent' ||
      !summary.info ||
      summary.info.id !== id ||
      !spellings.includes(summary.info.cwd)
    ) {
      continue;
    }
    seen.add(id);
    const titleRaw = summary.generated_title || summary.session_summary || null;
    out.push({
      id,
      title: sessionsKit.clipTitle(titleRaw),
      at: Date.parse(summary.updated_at || summary.last_active_at || '') || st.mtimeMs,
      born: Date.parse(summary.created_at || '') || st.birthtimeMs,
    });
  }
  return out.sort((a, b) => b.at - a.at).slice(0, sessionsKit.MAX_PER_RUNTIME);
}

function readGrokTranscript(ctx, { cwd, sessionId }) {
  if (!cwd) return null;
  const dir = findGrokSessionDir(ctx, kit.spellingsOf(cwd), sessionId);
  if (!dir) return null;
  const raw = sessionsKit.readTailRaw(
    path.join(dir, 'updates.jsonl'),
    sessionsKit.MAX_TRANSCRIPT_BYTES,
  );
  if (!raw) return null;

  const out = [];
  let role = null;
  let pending = '';
  const flush = () => {
    const body = pending.trim();
    if (body) out.push(role === 'user' ? `\n› ${body}\n` : body);
    role = null;
    pending = '';
  };

  for (const line of raw.split('\n')) {
    if (!line.startsWith('{')) continue;
    let rec;
    try {
      rec = JSON.parse(line);
    } catch (_) {
      continue;
    }
    const update = rec && rec.params && rec.params.update;
    if (!update || typeof update !== 'object') continue;
    if (
      update.sessionUpdate === 'user_message_chunk' ||
      update.sessionUpdate === 'agent_message_chunk'
    ) {
      const nextRole = update.sessionUpdate === 'user_message_chunk' ? 'user' : 'assistant';
      const text = update.content && update.content.text;
      if (typeof text !== 'string') continue;
      if (role && role !== nextRole) flush();
      role = nextRole;
      pending += text;
      continue;
    }
    if (update.sessionUpdate === 'tool_call') {
      flush();
      const name = String(update.title || update.kind || 'tool')
        .replace(/\s+/g, ' ')
        .trim();
      out.push(`[${name || 'tool'}]`);
    }
  }
  flush();
  return out.length ? out.join('\n') : null;
}

function extractGrokLinksFromDir(dir) {
  const raw = sessionsKit.readTailRaw(
    path.join(dir, 'updates.jsonl'),
    sessionsKit.TRANSCRIPT_LINK_TAIL_BYTES,
  );
  const map = new Map();
  if (!raw) return map;

  let pending = '';
  const flush = () => {
    if (pending) {
      sessionsKit.extractMarkdownFileLinks(pending, map);
      pending = '';
    }
  };
  for (const line of raw.split('\n')) {
    if (!line.startsWith('{')) continue;
    let rec;
    try {
      rec = JSON.parse(line);
    } catch (_) {
      continue;
    }
    const update = rec && rec.params && rec.params.update;
    if (!update || typeof update !== 'object') continue;
    if (update.sessionUpdate === 'agent_message_chunk') {
      const text = update.content && update.content.text;
      if (typeof text === 'string') pending += text;
    } else if (
      update.sessionUpdate === 'user_message_chunk' ||
      update.sessionUpdate === 'tool_call'
    ) {
      flush();
    }
  }
  flush();
  return map;
}

async function extractGrokFileLinks(ctx, { cwd, projectPath, sessionId }) {
  const spellings = sessionsKit.dirSpellings(cwd, projectPath);
  if (!spellings.length) return [];

  const dirs = [];
  if (sessionId) {
    const dir = findGrokSessionDir(ctx, spellings, sessionId);
    if (dir) dirs.push(dir);
  } else {
    const dirsToList = [...new Set([cwd, projectPath].filter(Boolean))];
    const listed = (await Promise.all(dirsToList.map((d) => listGrokSessions(ctx, d))))
      .flat()
      .sort((a, b) => b.at - a.at);
    const seen = new Set();
    for (const row of listed) {
      if (dirs.length >= 2) break;
      if (seen.has(row.id)) continue;
      seen.add(row.id);
      const dir = findGrokSessionDir(ctx, spellings, row.id);
      if (dir && !dirs.includes(dir)) dirs.push(dir);
    }
  }

  return sessionsKit.mergeLinkMaps(dirs.map(extractGrokLinksFromDir));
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

function grokIsSafeInventorySelector(selector) {
  return (
    /^(?:cli|config|project|user)\/[a-f0-9]{8}\/[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(selector) ||
    /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}(?:@[A-Za-z0-9][A-Za-z0-9._-]{0,127})?$/.test(selector)
  );
}

function grokDirectSource(selector) {
  if (path.isAbsolute(selector)) return true;
  if (
    /^[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._-]*(?:@[A-Za-z0-9._/-]+)?(?:#[A-Za-z0-9._/-]+)?$/.test(
      selector,
    )
  )
    return !selector.includes('..');
  if (!/^https:\/\//i.test(selector)) return false;
  try {
    const url = new URL(selector);
    return (
      url.protocol === 'https:' &&
      !!url.hostname &&
      !url.username &&
      !url.password &&
      !url.search &&
      (!url.port || url.port === '443') &&
      url.pathname !== '/'
    );
  } catch (_) {
    return false;
  }
}

function grokSourceLabel(selector) {
  if (path.isAbsolute(selector)) return path.basename(selector) || selector;
  if (/^https:\/\//i.test(selector)) {
    try {
      return path.basename(new URL(selector).pathname).replace(/\.git$/i, '') || selector;
    } catch (_) {
      return selector;
    }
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
    const scope = ['cli', 'config', 'project', 'user'].includes(nativeScope) ? nativeScope : 'user';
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

function grokNameFromSelector(selector) {
  if (/^(?:cli|config|project|user)\/[a-f0-9]{8}\//.test(selector)) return selector.split('/')[2];
  return selector.split('@')[0];
}

async function checkGrokUpdate(ctx) {
  const res = await ctx.execCli('grok', ['update', '--check', '--json'], { timeout: 15000 });
  if (!res || !res.ok) {
    const detail = (
      (res && (res.stderr || res.stdout || (res.error && res.error.message))) ||
      ''
    ).trim();
    return { ok: false, error: detail || 'grok update check failed' };
  }
  let data = null;
  try {
    data = JSON.parse(String(res.stdout || '').trim());
  } catch (_) {
    return { ok: false, error: 'Could not parse grok update check JSON' };
  }
  if (!data || typeof data !== 'object') {
    return { ok: false, error: 'Empty grok update check response' };
  }
  const latest = kit.normalizeVersion(
    data.latest ??
      data.latestVersion ??
      data.latest_version ??
      data.newVersion ??
      data.new_version ??
      data.targetVersion ??
      data.target_version,
  );
  const current = kit.normalizeVersion(
    data.current ??
      data.currentVersion ??
      data.current_version ??
      data.installed ??
      data.installedVersion ??
      data.installed_version,
  );
  const explicitAvailable =
    typeof data.updateAvailable === 'boolean'
      ? data.updateAvailable
      : typeof data.update_available === 'boolean'
        ? data.update_available
        : typeof data.available === 'boolean'
          ? data.available
          : typeof data.upToDate === 'boolean'
            ? !data.upToDate
            : typeof data.up_to_date === 'boolean'
              ? !data.up_to_date
              : undefined;
  return { ok: true, latest, current, available: explicitAvailable };
}

module.exports = {
  id: 'grok',
  label: 'Grok',
  bin: 'grok',
  hint: 'agent.hint.grok',
  binDirs: ['.grok/bin'],
  homeDir,
  launch: {
    baseArgs: ['--permission-mode', 'auto'],
    resumeArgs: ['--resume', '{id}'],
    continueArgs: ['--continue'],
  },
  instructions: {
    project: 'AGENTS.md',
    global: (ctx) => path.join(homeDir(ctx), 'AGENTS.md'),
  },
  memory: {
    globalDir: (ctx) => path.join(homeDir(ctx), 'memory'),
  },
  syncProtected: ['AGENTS.md', '.grok', '.agents'],
  tui: {
    nativeSelection: true,
    dedupeRedraws: false,
  },
  updates: {
    versionArgs: ['--version'],
    check: checkGrokUpdate,
    upgrade: kit.staticUpgrade('grok', ['update']),
  },
  sessions: {
    list: listGrokSessions,
    readTranscript: readGrokTranscript,
    extractFileLinks: extractGrokFileLinks,
  },
  localUsage: {
    collect: collectGrokLocalUsage,
  },
  options: [
    {
      id: 'model',
      labelKey: 'bar.model',
      order: 10,
      onDefault: 'omit',
      choices: discoverModels,
      readDefault(ctx) {
        const text = kit.readText(configFile(ctx));
        const val = kit.tomlTableKey(text, 'models', 'default');
        return val && kit.SAFE_ID.test(val) ? val : 'default';
      },
      configFiles: (ctx) => [configFile(ctx)],
      validate: (value) => typeof value === 'string' && kit.SAFE_ID.test(value),
      apply: (value) => ({ args: ['--model', value] }),
    },
    {
      id: 'effort',
      labelKey: 'bar.effort',
      order: 20,
      onDefault: 'omit',
      choices: () => EFFORT_CHOICES,
      readDefault(ctx) {
        const text = kit.readText(configFile(ctx));
        const val = kit.tomlTableKey(text, 'models', 'default_reasoning_effort');
        return val && EFFORT_LEVELS.includes(val) ? val : 'default';
      },
      configFiles: (ctx) => [configFile(ctx)],
      validate: (value) => EFFORT_LEVELS.includes(value),
      apply: (value) => ({ args: ['--reasoning-effort', value] }),
    },
  ],
  extensions: {
    envVars: ['GROK_HOME'],
    skills: {
      globalRoot: (ctx) => path.join(homeDir(ctx), 'skills'),
      projectRoot: (_ctx, projectPath) => path.join(projectPath, '.grok', 'skills'),
      sharedScopes: ['global', 'project'],
      sharedLinkScopes: [],
      extraRoots(ctx, { projectAncestors = [], homeDirOf, readToml, warn } = {}) {
        const roots = [];
        const claudeHome = typeof homeDirOf === 'function' ? homeDirOf('claude') : null;
        if (claudeHome) {
          roots.push({
            path: path.join(claudeHome, 'skills'),
            scope: 'global',
            source: 'claude',
          });
        }
        for (const base of projectAncestors) {
          roots.push({
            path: path.join(base, '.claude', 'skills'),
            scope: 'project',
            source: 'claude',
          });
        }
        try {
          const tomlFile = configFile(ctx);
          const parsed =
            typeof readToml === 'function' ? readToml(tomlFile) : readTomlConfig(tomlFile);
          const extra = parsed && parsed.skills && parsed.skills.paths;
          if (Array.isArray(extra)) {
            const home = path.resolve(ctx.homeDir);
            for (const value of extra) {
              if (typeof value !== 'string' || !value.trim()) continue;
              const expanded = value.replace(/^~(?=$|[\\/])/, home);
              const resolved = path.resolve(expanded);
              const isSkillFile = path.basename(resolved) === 'SKILL.md';
              roots.push({
                path: isSkillFile ? path.dirname(resolved) : resolved,
                scope: 'global',
                source: 'grok',
                managed: false,
                extra: true,
                skillFile: isSkillFile ? resolved : null,
              });
            }
          }
        } catch (error) {
          if (typeof warn === 'function') {
            warn(`Grok skill paths were not read: ${error.message}`);
          }
        }
        return roots;
      },
      nativeToggle: false,
    },
    plugins: {
      driver: 'cli',
      scopes: ['global', 'project'],
      installScopes: ['global'],
      installScopeError: 'Grok installs are user-scoped; project installation is not supported',
      requiresTrust: true,
      toggleSupported: true,
      previewArgs: ['plugin', 'list', '--available', '--json'],
      manifestFiles: ['.grok-plugin/plugin.json', '.claude-plugin/plugin.json', 'plugin.json'],
      roots: (ctx, scope, projectPath) =>
        scope === 'global'
          ? [
              path.join(homeDir(ctx), 'plugins'),
              path.join(homeDir(ctx), 'installed-plugins'),
              path.join(path.resolve(ctx.homeDir), '.claude', 'plugins'),
            ]
          : projectPath
            ? [
                path.join(projectPath, '.grok', 'plugins'),
                path.join(projectPath, '.claude', 'plugins'),
              ]
            : [],
      isSafeInventorySelector: grokIsSafeInventorySelector,
      nameFromSelector: grokNameFromSelector,
      validateSelector(selector, defaultValidate) {
        if (grokDirectSource(selector)) return selector;
        if (/^(?:cli|config|project|user)\/[a-f0-9]{8}\//.test(selector)) {
          throw new Error('Choose a Grok plugin source, not a scoped inventory ID');
        }
        return defaultValidate(selector);
      },
      async list(_ctx, helpers, scope) {
        const inspectScope = scope === 'project' ? 'project' : 'global';
        const records = await helpers.jsonInventory(inspectScope, ['inspect', '--json']);
        const installed = await helpers.jsonInventory(scope, ['plugin', 'list', '--json']);
        const projectRecords =
          scope === 'global' && helpers.project
            ? await helpers.jsonInventory('project', ['inspect', '--json'])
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
            helpers.warn(`Grok reported an unsupported plugin scope: ${record.scope || 'missing'}`);
            continue;
          }
          if (
            normalized.scope !== scope ||
            record.installed === false ||
            record.isInstalled === false
          )
            continue;
          const selector = String(record.name || '');
          const fullId = grokPluginId(record, normalized.nativeScope);
          if (!grokIsSafeInventorySelector(selector) || !fullId) continue;
          const pluginPath = canonicalDirectory(
            record.path || record.installPath || record.directory,
          );
          const matchingInstalls = installed.filter((entry) => {
            if (entry.name !== selector) return false;
            const repoPath = canonicalDirectory(entry.path);
            return Boolean(pluginPath) && Boolean(repoPath) && helpers.inside(repoPath, pluginPath);
          });
          const install = matchingInstalls.length === 1 ? matchingInstalls[0] : null;
          const removable =
            scope === 'global' &&
            normalized.nativeScope === 'user' &&
            Boolean(install) &&
            installedByName.get(selector) === 1 &&
            typeof install.repo_key === 'string' &&
            installedByRepo.get(install.repo_key) === 1;
          const removalReason =
            scope === 'project'
              ? 'Grok does not expose native uninstall for project-local plugins.'
              : !install
                ? 'This Grok plugin is not uniquely registered in the native user install registry.'
                : installedByName.get(selector) !== 1
                  ? 'Grok uninstall accepts plugin names, and the native registry has ambiguous matches.'
                  : installedByRepo.get(install.repo_key) !== 1
                    ? 'Grok uninstall removes every plugin from a source repository; selective removal is unavailable.'
                    : undefined;
          const row = helpers.makeRow(
            scope,
            normalized.nativeScope,
            { ...record, pluginId: fullId },
            {
              selector: fullId,
              identity: fullId,
              enabled: null,
              toggle: false,
              toggleReason:
                'Grok inspect reports plugin trust, not effective enablement; the native CLI inventory omits enablement.',
              ...(scope === 'global' && projectNames.has(selector)
                ? { projectOverride: true }
                : {}),
              removable,
              removalReason,
            },
          );
          if (row) rows.push(row);
        }
        return rows;
      },
      async preview(_ctx, helpers, { scope, selector }) {
        const records = await helpers.jsonInventory(
          scope,
          ['plugin', 'list', '--available', '--json'],
          'available',
        );
        const item = records.find((record) => helpers.selectorFor(record) === selector);
        if (!item && grokDirectSource(selector)) {
          return {
            ok: true,
            items: [
              {
                name: grokSourceLabel(selector),
                description:
                  'The native runtime will resolve this source; package metadata is not available until installation.',
                selector,
                components: { metadataAvailable: false },
              },
            ],
          };
        }
        if (!item) {
          throw new Error(
            'The native grok catalogue did not return that plugin; check the selector and marketplace',
          );
        }
        const row = helpers.makeRow(scope, scope === 'global' ? 'user' : 'project', item, {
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
      },
      async install(_ctx, helpers, { scope, selector }) {
        await helpers.run(['plugin', 'install', selector, '--trust'], helpers.cwdFor(scope));
      },
      async remove(_ctx, helpers, { row, scope }) {
        await helpers.run(
          ['plugin', 'uninstall', grokNameFromSelector(row.selector), '--confirm'],
          helpers.cwdFor(scope),
        );
      },
      async setEnabled(_ctx, helpers, { row, scope, enabled }) {
        const status = row.agents.find((entry) => entry.id === 'grok');
        if (!status?.toggle) {
          throw new Error(status?.reason || 'Grok has no verified effective plugin toggle here');
        }
        await helpers.run(
          ['plugin', enabled ? 'enable' : 'disable', grokNameFromSelector(row.selector)],
          helpers.cwdFor(scope),
        );
      },
    },
  },
};
