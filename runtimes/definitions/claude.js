const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const kit = require('../kit');
const quotaKit = require('../quota-kit');
const sessionsKit = require('../sessions-kit');

const CLAUDE_MAX_FILES = 40;

const CLAUDE_API_DEFAULT = 'https://api.anthropic.com/api/oauth';
const CLAUDE_BETA = 'oauth-2025-04-20';
const UUID_RE = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const CURRENCY_RE = /^[A-Z]{3}$/;

const CLAUDE_KIND_MAP = {
  session: 'session',
  weekly_all: 'week',
  weekly_scoped: 'scoped',
};

const CLAUDE_LEGACY_FIELDS = [
  ['session', 'five_hour', null],
  ['week', 'seven_day', null],
  ['scoped', 'seven_day_opus', 'Opus'],
  ['scoped', 'seven_day_sonnet', 'Sonnet'],
];

const MODELS = [
  kit.DEFAULT_MODEL_CHOICE,
  kit.optionChoice('opus', 'Opus', 'model.hint.opus'),
  kit.optionChoice('opus[1m]', 'Opus 1M', 'model.hint.opus1m'),
  kit.optionChoice('sonnet', 'Sonnet', 'model.hint.sonnet'),
  kit.optionChoice('sonnet[1m]', 'Sonnet 1M', 'model.hint.sonnet1m'),
  kit.optionChoice('haiku', 'Haiku', 'model.hint.haiku'),
  kit.optionChoice('fable', 'Fable', 'model.hint.fable'),
];

const EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max', 'ultracode'];
const EFFORT_CHOICES = [
  kit.DEFAULT_CHOICE,
  ...EFFORT_LEVELS.map((id) =>
    kit.optionChoice(id, id, id === 'ultracode' ? 'bar.effort.hint.ultracode' : null),
  ),
];

function homeDir(ctx) {
  return kit.resolveEnvDir(ctx, 'CLAUDE_CONFIG_DIR', '.claude');
}

function settingsFile(ctx) {
  return path.join(homeDir(ctx), 'settings.json');
}

function readOAuthToken(ctx) {
  const fromEnv = ctx && ctx.env && ctx.env.CLAUDE_CODE_OAUTH_TOKEN;
  if (typeof fromEnv === 'string' && fromEnv) return fromEnv;
  const creds = kit.readJson(path.join(homeDir(ctx), '.credentials.json'));
  if (!creds || typeof creds !== 'object') return null;

  const known = creds.claudeAiOauth && creds.claudeAiOauth.accessToken;
  if (typeof known === 'string' && known) return known;

  const seen = new Set();
  const walk = (node) => {
    if (!node || typeof node !== 'object' || seen.has(node)) return null;
    seen.add(node);
    for (const [key, val] of Object.entries(node)) {
      if (typeof val === 'string' && val && /access/i.test(key) && /token/i.test(key)) return val;
      const hit = walk(val);
      if (hit) return hit;
    }
    return null;
  };
  return walk(creds);
}

function scopeLabel(entry) {
  const model = entry && entry.scope && entry.scope.model;
  const name = model && (model.display_name || model.id);
  return typeof name === 'string' && name ? name : null;
}

function normalizeClaudeQuota(body, prepaid = null) {
  const data = body && typeof body === 'object' ? body : {};
  const windows = {};

  if (Array.isArray(data.limits) && data.limits.length > 0) {
    for (const entry of data.limits) {
      if (!entry || typeof entry !== 'object') continue;
      const key = CLAUDE_KIND_MAP[entry.kind];
      if (!key || windows[key]) continue;
      const pct = quotaKit.toPct(entry.percent);
      if (pct === null) continue;
      windows[key] = {
        pct,
        resetsAt: quotaKit.toReset(entry.resets_at),
        severity: typeof entry.severity === 'string' ? entry.severity : null,
        label: key === 'scoped' ? scopeLabel(entry) : null,
      };
    }
  } else {
    for (const [key, field, label] of CLAUDE_LEGACY_FIELDS) {
      if (windows[key]) continue;
      const entry = data[field];
      if (!entry || typeof entry !== 'object') continue;
      const pct = quotaKit.toPct(entry.utilization);
      if (pct === null) continue;
      windows[key] = {
        pct,
        resetsAt: quotaKit.toReset(entry.resets_at),
        severity: null,
        label,
      };
    }
  }

  // Prepaid wallet balance is in cents; extra_usage.monthly_limit is a spending cap and ignored.
  if (
    prepaid &&
    typeof prepaid.amount === 'number' &&
    Number.isFinite(prepaid.amount) &&
    prepaid.amount >= 0 &&
    typeof prepaid.currency === 'string' &&
    CURRENCY_RE.test(prepaid.currency)
  ) {
    windows.credits = { balance: prepaid.amount / 100, currency: prepaid.currency };
  }

  return Object.keys(windows).length > 0 ? windows : null;
}

async function fetchPrepaidCredits(ctx, apiBase, headers) {
  const profile = await quotaKit.safeFetchJson(ctx, `${apiBase}/profile`, {
    headers,
    timeout: 5000,
    redirect: 'error',
  });
  if (!profile.ok) return null;
  const org = profile.data && profile.data.organization && profile.data.organization.uuid;
  if (typeof org !== 'string' || !UUID_RE.test(org)) return null;
  const wallet = await quotaKit.safeFetchJson(
    ctx,
    `${apiBase}/organizations/${org}/prepaid/credits`,
    {
      headers: {
        ...headers,
        'x-organization-uuid': org,
        'anthropic-version': '2023-06-01',
      },
      timeout: 5000,
      redirect: 'error',
    },
  );
  return wallet.ok ? wallet.data : null;
}

async function fetchClaudeQuota(ctx) {
  const token = readOAuthToken(ctx);
  if (!token) return { ok: false, reason: 'no-token' };

  const apiBase = ((ctx.env && ctx.env.CLAUDE_OAUTH_API_BASE) || CLAUDE_API_DEFAULT).replace(
    /\/+$/,
    '',
  );
  const headers = {
    Authorization: `Bearer ${token}`,
    'anthropic-beta': CLAUDE_BETA,
    'Content-Type': 'application/json',
  };

  const creditsPromise = fetchPrepaidCredits(ctx, apiBase, headers);
  const usageRes = await quotaKit.safeFetchJson(ctx, `${apiBase}/usage`, {
    headers,
    timeout: 15000,
  });
  if (!usageRes.ok) {
    creditsPromise.catch(() => null);
    return { ok: false, reason: usageRes.reason };
  }
  const prepaid = await creditsPromise.catch(() => null);
  const windows = normalizeClaudeQuota(usageRes.data, prepaid);
  if (!windows) {
    return { ok: false, reason: 'shape', keys: Object.keys(usageRes.data || {}) };
  }
  return { ok: true, ...windows };
}

async function parseClaudeUsageFile(file, fallbackMs) {
  const days = {};
  let sessionDay = null;
  await quotaKit.streamJsonLines(file, (line) => {
    if (!line.includes('input_tokens')) return;
    let rec;
    try {
      rec = JSON.parse(line);
    } catch (_) {
      return;
    }
    const msg = rec && rec.message ? rec.message : {};
    const u = msg.usage || (rec && rec.usage);
    if (!u || typeof u.input_tokens !== 'number') return;

    const tokens =
      (u.input_tokens || 0) +
      (u.output_tokens || 0) +
      (u.cache_creation_input_tokens || 0) +
      (u.cache_read_input_tokens || 0);
    const ts = quotaKit.normalizeTimestampMs(rec.timestamp, fallbackMs);
    const dayKey = quotaKit.localDay(ts);
    if (!dayKey) return;
    quotaKit.addDayBucket(days, dayKey, tokens, 1, 0);
    if (!sessionDay) sessionDay = dayKey;
  });
  if (sessionDay) quotaKit.addDayBucket(days, sessionDay, 0, 0, 1);
  return days;
}

async function collectClaudeLocalUsage(ctx, fileCache) {
  const projectsDir = path.join(homeDir(ctx), 'projects');
  const files = quotaKit.walkFiles(projectsDir, (_full, name) => name.endsWith('.jsonl'));
  const combined = {};
  const fallbackMs = kit.nowOf(ctx.clock);

  for (const file of files) {
    let st;
    try {
      st = fs.statSync(file);
    } catch (_) {
      continue;
    }
    const days = await fileCache.read(file, st, () =>
      parseClaudeUsageFile(file, st.mtimeMs || fallbackMs),
    );
    quotaKit.mergeDayMaps(combined, days);
  }
  return combined;
}

function projectsRoot(ctx) {
  return path.join(homeDir(ctx), 'projects');
}

function claudeTitle(text) {
  return (
    sessionsKit.lastRegexMatch(text, /"aiTitle":"((?:[^"\\]|\\.)*)"/g) ||
    sessionsKit.lastRegexMatch(text, /"lastPrompt":"((?:[^"\\]|\\.)*)"/g)
  );
}

async function listClaudeSessions(ctx, cwd) {
  const spellings = kit.spellingsOf(cwd);
  const base = projectsRoot(ctx);
  const dirs = [...new Set(spellings.map(kit.slugify))].map((n) => path.join(base, n));

  const stats = [];
  for (const dir of dirs) {
    let names;
    try {
      names = await fsp.readdir(dir);
    } catch (_) {
      continue;
    }
    for (const name of names) {
      if (!name.endsWith('.jsonl') || !kit.SAFE_SESSION_ID.test(name.slice(0, -6))) continue;
      try {
        const st = await fsp.stat(path.join(dir, name));
        if (st.isFile()) stats.push({ dir, name, at: st.mtimeMs, born: st.birthtimeMs });
      } catch (_) {
        /* raced away */
      }
    }
  }
  const newest = stats.sort((a, b) => b.at - a.at);

  const out = [];
  const seen = new Set();
  let opened = 0;
  for (const { dir, name, at, born } of newest) {
    if (out.length >= sessionsKit.MAX_PER_RUNTIME || opened >= CLAUDE_MAX_FILES) break;
    const id = name.slice(0, -6);
    if (seen.has(id)) continue;
    seen.add(id);
    opened += 1;
    const file = path.join(dir, name);
    const head = await kit.readHead(file, sessionsKit.MARK_BYTES);

    const owner = /"cwd":"((?:[^"\\]|\\.)*)"/.exec(head);
    if (owner && !spellings.includes(sessionsKit.unquoteJsonString(owner[1]))) continue;

    const entry = /"entrypoint":"([^"]*)"/.exec(head);
    if (entry && entry[1] !== 'cli') continue;

    const title =
      claudeTitle(await kit.readTail(file, sessionsKit.TAIL_BYTES)) ||
      claudeTitle(head) ||
      claudeTitle(await kit.readHead(file, sessionsKit.HEAD_BYTES));
    out.push({
      id,
      title: sessionsKit.clipTitle(title),
      at,
      born,
    });
  }
  return out;
}

function findClaudeSessionFile(ctx, spellings, sessionId) {
  const base = projectsRoot(ctx);
  let best = null;
  let bestMtime = -1;
  for (const spelling of spellings) {
    const file = path.join(base, kit.slugify(spelling), `${sessionId}.jsonl`);
    if (!sessionsKit.isFileInsideDir(base, file)) continue;
    try {
      const st = fs.statSync(file);
      if (st.mtimeMs >= bestMtime) {
        best = file;
        bestMtime = st.mtimeMs;
      }
    } catch (_) {
      /* skip */
    }
  }
  return best;
}

function readClaudeTranscript(ctx, { cwd, sessionId }) {
  if (!cwd) return null;
  const spellings = kit.spellingsOf(cwd);
  const file = findClaudeSessionFile(ctx, spellings, sessionId);
  if (!file) return null;
  const raw = sessionsKit.readTailRaw(file, sessionsKit.MAX_TRANSCRIPT_BYTES);
  if (!raw) return null;

  const out = [];
  for (const line of raw.split('\n')) {
    if (!line.startsWith('{')) continue;
    let rec;
    try {
      rec = JSON.parse(line);
    } catch (_) {
      continue;
    }
    if (rec.type !== 'user' && rec.type !== 'assistant') continue;
    const body = sessionsKit.contentBlocksToText(rec.message && rec.message.content).trim();
    if (!body) continue;
    if (rec.type === 'user' && /^<(local-command|command-name|system-reminder)/.test(body)) {
      continue;
    }
    out.push(rec.type === 'user' ? `\n› ${body}\n` : body);
  }
  return out.length ? out.join('\n') : null;
}

function extractClaudeLinksFromFile(file) {
  const raw = sessionsKit.readTailRaw(file, sessionsKit.TRANSCRIPT_LINK_TAIL_BYTES);
  const map = new Map();
  if (!raw) return map;
  for (const line of raw.split('\n')) {
    if (!line || line[0] !== '{' || !line.includes('](')) continue;
    let rec;
    try {
      rec = JSON.parse(line);
    } catch (_) {
      continue;
    }
    if (!rec || rec.type !== 'assistant') continue;
    const content = rec.message && rec.message.content;
    if (typeof content === 'string') {
      sessionsKit.extractMarkdownFileLinks(content, map);
    } else if (Array.isArray(content)) {
      for (const block of content) {
        if (block && block.type === 'text' && typeof block.text === 'string') {
          sessionsKit.extractMarkdownFileLinks(block.text, map);
        }
      }
    }
  }
  return map;
}

async function extractClaudeFileLinks(ctx, { cwd, projectPath, sessionId }) {
  const spellings = sessionsKit.dirSpellings(cwd, projectPath);
  if (!spellings.length) return [];

  const files = [];
  if (sessionId) {
    const file = findClaudeSessionFile(ctx, spellings, sessionId);
    if (file) files.push(file);
  } else {
    const dirsToList = [...new Set([cwd, projectPath].filter(Boolean))];
    const listed = (await Promise.all(dirsToList.map((d) => listClaudeSessions(ctx, d))))
      .flat()
      .sort((a, b) => b.at - a.at);
    const seen = new Set();
    for (const row of listed) {
      if (files.length >= 2) break;
      if (seen.has(row.id)) continue;
      seen.add(row.id);
      const file = findClaudeSessionFile(ctx, spellings, row.id);
      if (file && !files.includes(file)) files.push(file);
    }
  }

  return sessionsKit.mergeLinkMaps(files.map(extractClaudeLinksFromFile));
}

module.exports = {
  id: 'claude',
  label: 'Claude Code',
  bin: 'claude',
  hint: 'agent.hint.claude',
  homeDir,
  launch: {
    baseArgs: ['--dangerously-skip-permissions'],
    resumeArgs: ['--resume', '{id}'],
    continueArgs: ['--continue'],
  },
  instructions: {
    project: 'CLAUDE.md',
    global: (ctx) => path.join(homeDir(ctx), 'CLAUDE.md'),
  },
  memory: {
    slugFor: kit.slugify,
    projectDir: (ctx, projectPath) =>
      path.join(homeDir(ctx), 'projects', kit.slugify(projectPath), 'memory'),
    listOrphans(ctx, claimedProjectPaths) {
      const projectsDir = path.join(homeDir(ctx), 'projects');
      const claimed = new Set((claimedProjectPaths || []).map((p) => kit.slugify(p)));
      const homeSlug = kit.slugify(ctx.homeDir);
      let entries = [];
      try {
        entries = fs.readdirSync(projectsDir, { withFileTypes: true });
      } catch (_) {
        return [];
      }
      const out = [];
      for (const entry of entries) {
        if (!entry.isDirectory() || claimed.has(entry.name)) continue;
        out.push({
          slug: entry.name,
          dir: path.join(projectsDir, entry.name, 'memory'),
          anchored: entry.name.startsWith(homeSlug),
        });
      }
      return out;
    },
    resolveOrphan(ctx, { slug, sourceHome }) {
      const srcSlug = kit.slugify(sourceHome || '');
      const rawSlug = String(slug || '');
      if (!srcSlug || !rawSlug.startsWith(srcSlug)) return null;
      const localSlug = kit.slugify(ctx.homeDir) + kit.slugify(rawSlug.slice(srcSlug.length));
      return {
        slug: localSlug,
        dir: path.join(homeDir(ctx), 'projects', localSlug, 'memory'),
      };
    },
  },
  syncProtected: ['CLAUDE.md', '.claude'],
  tui: {
    nativeSelection: true,
    dedupeRedraws: false,
    askingScreenPatterns: [/\bReady to code\?/],
  },
  updates: {
    versionArgs: ['--version'],
    check: kit.npmLatestCheck('@anthropic-ai/claude-code'),
    upgrade: kit.staticUpgrade('claude', ['update']),
  },
  sessions: {
    list: listClaudeSessions,
    readTranscript: readClaudeTranscript,
    extractFileLinks: extractClaudeFileLinks,
  },
  quota: {
    fingerprint: (ctx) => quotaKit.fingerprintOf(readOAuthToken(ctx)),
    fetch: fetchClaudeQuota,
  },
  localUsage: {
    collect: collectClaudeLocalUsage,
  },
  options: [
    {
      id: 'model',
      labelKey: 'bar.model',
      order: 10,
      onDefault: 'omit',
      choices: () => MODELS,
      readDefault(ctx) {
        const data = kit.readJson(settingsFile(ctx));
        return data && typeof data.model === 'string' && data.model ? data.model : 'default';
      },
      configFiles: (ctx) => [settingsFile(ctx)],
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
        const data = kit.readJson(settingsFile(ctx));
        const lvl = data && data.effortLevel;
        return typeof lvl === 'string' && kit.SAFE_LEVEL.test(lvl) ? lvl : 'default';
      },
      configFiles: (ctx) => [settingsFile(ctx)],
      validate: (value) => EFFORT_LEVELS.includes(value),
      apply: (value) => ({ args: ['--effort', value] }),
    },
  ],
  extensions: {
    envVars: ['CLAUDE_CONFIG_DIR'],
    skills: {
      globalRoot: (ctx) => path.join(homeDir(ctx), 'skills'),
      projectRoot: (_ctx, projectPath) => path.join(projectPath, '.claude', 'skills'),
      sharedScopes: [],
      sharedLinkScopes: ['global', 'project'],
      nativeToggle: true,
      toggleDriver: 'config',
      matchByName: true,
      configFiles(ctx, ancestors = []) {
        const files = [settingsFile(ctx)];
        for (const base of ancestors) {
          files.push(
            path.join(base, '.claude', 'settings.json'),
            path.join(base, '.claude', 'settings.local.json'),
          );
        }
        return files;
      },
      writeTarget(ctx, projectPath) {
        return projectPath
          ? path.join(projectPath, '.claude', 'settings.local.json')
          : settingsFile(ctx);
      },
      readSkillEnabled(config, name) {
        const override = config && config.skillOverrides && config.skillOverrides[name];
        if (['on', 'off', 'name-only', 'user-invocable-only'].includes(override)) {
          return override !== 'off';
        }
        return undefined;
      },
      applySkillEnabled(config, name, enabled) {
        config.skillOverrides ||= {};
        if (
          !config.skillOverrides ||
          Array.isArray(config.skillOverrides) ||
          typeof config.skillOverrides !== 'object'
        ) {
          throw new Error('Invalid Claude skillOverrides setting');
        }
        config.skillOverrides[name] = enabled ? 'on' : 'off';
        return config;
      },
    },
    plugins: {
      driver: 'cli',
      scopes: ['global', 'project'],
      installScopes: ['global', 'project'],
      requiresTrust: false,
      toggleSupported: true,
      previewArgs: ['plugin', 'list', '--available', '--json'],
      manifestFiles: ['.claude-plugin/plugin.json', 'plugin.json'],
      roots: (ctx, scope, projectPath) =>
        scope === 'global'
          ? [path.join(homeDir(ctx), 'plugins')]
          : projectPath
            ? [path.join(projectPath, '.claude', 'plugins')]
            : [],
      async list(_ctx, helpers, scope) {
        const records = await helpers.jsonInventory(scope, ['plugin', 'list', '--json']);
        const rows = [];
        for (const record of records) {
          const normalized = helpers.normalizeScope(record, scope);
          if (
            normalized.scope !== scope ||
            record.installed === false ||
            record.isInstalled === false
          )
            continue;
          const selector = helpers.selectorFor(record);
          const removable = record.installed !== false && record.isInstalled !== false;
          const row = helpers.makeRow(scope, normalized.nativeScope, record, {
            selector,
            removable,
          });
          if (row) rows.push(row);
        }
        return rows;
      },
      async install(_ctx, helpers, { scope, selector }) {
        await helpers.run(
          ['plugin', 'install', selector, '--scope', scope === 'global' ? 'user' : 'project'],
          helpers.cwdFor(scope),
        );
      },
      async remove(_ctx, helpers, { row, scope }) {
        await helpers.run(
          ['plugin', 'uninstall', row.selector, '--scope', row.nativeScope, '--keep-data'],
          helpers.cwdFor(scope),
        );
      },
      async setEnabled(_ctx, helpers, { row, scope, enabled }) {
        await helpers.run(
          ['plugin', enabled ? 'enable' : 'disable', row.selector, '--scope', row.nativeScope],
          helpers.cwdFor(scope),
        );
      },
    },
  },
};
