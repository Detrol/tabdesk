const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { pathToFileURL } = require('url');
const kit = require('../kit');
const quotaKit = require('../quota-kit');
const sessionsKit = require('../sessions-kit');

const ANTIGRAVITY_MAX_ROWS = 40;
const USER_REQUEST_RE = /^<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>$/;

const EFFORT_LEVELS = ['none', 'low', 'medium', 'high', 'xhigh', 'max'];
const EFFORT_CHOICES = [kit.DEFAULT_CHOICE, ...EFFORT_LEVELS.map((id) => kit.optionChoice(id))];

function homeDir(ctx) {
  return kit.resolveEnvDir(ctx, 'AGY_HOME', '.gemini', 'antigravity-cli');
}

function settingsFile(ctx) {
  return path.join(homeDir(ctx), 'settings.json');
}

function readDefaultModel(ctx) {
  const data = kit.readJson(settingsFile(ctx));
  const raw = data && typeof data.model === 'string' ? data.model.trim() : '';
  return raw || 'default';
}

function normalizeModelText(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function selectAntigravityGroup(groups, targetModel) {
  const valid = groups.filter((g) => g && typeof g === 'object' && Array.isArray(g.buckets));
  if (valid.length === 0) return null;
  if (!targetModel || targetModel === 'default') return valid[0];

  const stripped = targetModel.replace(/\s*\([^)]*\)\s*/g, ' ').trim();
  const candidates = [normalizeModelText(targetModel), normalizeModelText(stripped)].filter(
    Boolean,
  );

  for (const group of valid) {
    const haystack = normalizeModelText(`${group.name || ''} ${group.description || ''}`);
    if (candidates.some((cand) => cand && haystack.includes(cand))) {
      return group;
    }
  }

  const familyGroups = [
    ['claude', 'opus', 'sonnet', 'haiku', 'gpt', 'openai'],
    ['gemini', 'neon', 'flash'],
  ];
  const lowerTarget = normalizeModelText(targetModel);
  for (const keywords of familyGroups) {
    if (!keywords.some((kw) => lowerTarget.includes(kw))) continue;
    const hit = valid.find((group) => {
      const haystack = normalizeModelText(`${group.name || ''} ${group.description || ''}`);
      return keywords.some((kw) => haystack.includes(kw));
    });
    if (hit) return hit;
  }

  return valid[0];
}

function classifyCliFailure(res, messageText = '') {
  if (res && res.error && (res.error.killed || res.error.code === 'ETIMEDOUT')) {
    return 'timeout';
  }
  const combined = `${(res && res.stderr) || ''} ${(res && res.stdout) || ''} ${messageText}`;
  if (/\b(401|403|unauthorized|unauthenticated|invalid[_ ]token|token expired)\b/i.test(combined)) {
    return 'auth';
  }
  if (/\b(not logged in|no credentials|sign in|login required)\b/i.test(combined)) {
    return 'no-token';
  }
  return 'network';
}

function normalizeAntigravityQuota(payload, targetModel) {
  if (!payload || typeof payload !== 'object') return { ok: false, reason: 'shape' };
  if (typeof payload.status === 'string' && payload.status.toUpperCase() !== 'SUCCESS') {
    const msg =
      (payload.error && (payload.error.message || payload.error)) ||
      (payload.command && payload.command.error) ||
      payload.message ||
      '';
    return { ok: false, reason: classifyCliFailure(null, String(msg)) };
  }

  const groups =
    (payload.command && payload.command.data && payload.command.data.groups) ||
    (payload.data && payload.data.groups) ||
    payload.groups;
  if (!Array.isArray(groups) || groups.length === 0) return { ok: false, reason: 'shape' };

  const selected = selectAntigravityGroup(groups, targetModel);
  if (!selected) return { ok: false, reason: 'shape' };

  const windows = {};
  for (const bucket of selected.buckets) {
    if (!bucket || typeof bucket !== 'object') continue;
    const winKey = bucket.window === '5h' ? 'session' : bucket.window === 'weekly' ? 'week' : null;
    if (!winKey || windows[winKey]) continue;
    if (
      typeof bucket.remaining_fraction !== 'number' ||
      !Number.isFinite(bucket.remaining_fraction)
    ) {
      continue;
    }
    const pct = quotaKit.toPct((1 - bucket.remaining_fraction) * 100);
    if (pct === null) continue;
    windows[winKey] = {
      pct,
      resetsAt: quotaKit.toReset(bucket.reset_time),
      severity: null,
      label: null,
    };
  }

  return Object.keys(windows).length > 0
    ? { ok: true, ...windows }
    : { ok: false, reason: 'shape' };
}

async function fetchAntigravityQuota(ctx) {
  const res = await ctx.execCli('agy', ['usage', '--json'], { timeout: 15000 });
  if (!res.ok) {
    return { ok: false, reason: classifyCliFailure(res) };
  }
  let payload;
  try {
    payload = JSON.parse(String(res.stdout || '').trim());
  } catch (_) {
    return { ok: false, reason: 'shape' };
  }
  return normalizeAntigravityQuota(payload, readDefaultModel(ctx));
}

async function parseAntigravityTranscriptUsage(file, fallbackMs) {
  const days = {};
  let sessionDay = null;

  await quotaKit.streamJsonLines(file, (line) => {
    if (!line.startsWith('{')) return;
    let rec;
    try {
      rec = JSON.parse(line);
    } catch (_) {
      return;
    }
    if (!rec || typeof rec !== 'object') return;
    const u = rec.usage && typeof rec.usage === 'object' ? rec.usage : rec;
    const hasTokens =
      typeof u.input_tokens === 'number' ||
      typeof u.output_tokens === 'number' ||
      typeof u.cache_read_tokens === 'number';
    const isPlanner = rec.type === 'PLANNER_RESPONSE';
    if (!isPlanner && !hasTokens) return;

    const tokens =
      (Number(u.input_tokens) || 0) +
      (Number(u.output_tokens) || 0) +
      (Number(u.cache_read_tokens) || 0) +
      (Number(u.cache_write_tokens) || 0);
    const ts = quotaKit.normalizeTimestampMs(rec.created_at || rec.timestamp, fallbackMs);
    const dayKey = quotaKit.localDay(ts);
    if (!dayKey) return;
    quotaKit.addDayBucket(days, dayKey, Math.max(0, tokens), 1, 0);
    if (!sessionDay) sessionDay = dayKey;
  });

  if (sessionDay) quotaKit.addDayBucket(days, sessionDay, 0, 0, 1);
  return days;
}

async function collectAntigravityLocalUsage(ctx, fileCache) {
  const brainDir = path.join(homeDir(ctx), 'brain');
  const files = quotaKit.walkFiles(brainDir, (_full, name) => name === 'transcript.jsonl');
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
      parseAntigravityTranscriptUsage(file, st.mtimeMs || fallbackMs),
    );
    quotaKit.mergeDayMaps(combined, days);
  }
  return combined;
}

async function discoverModels(ctx) {
  const cacheKey = `antigravity:model:${homeDir(ctx)}`;
  const hit = ctx.choiceCache.get(cacheKey, ctx.clock);
  if (hit) return hit;

  const res = await ctx.execCli('agy', ['models'], { timeout: 8000 });
  const parsed = res.ok && res.stdout ? kit.parseTsvModels(res.stdout) : [];
  const choices = [kit.DEFAULT_MODEL_CHOICE, ...parsed];
  return ctx.choiceCache.set(cacheKey, choices, ctx.clock);
}

function summariesDbPath(ctx) {
  return path.join(homeDir(ctx), 'conversation_summaries.db');
}

function workspaceUrisFor(spellings) {
  const uris = new Set();
  for (const spelling of spellings) {
    try {
      const uri = pathToFileURL(spelling).href;
      uris.add(uri);
      uris.add(uri.replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase()));
    } catch (_) {
      /* ignore non-path spelling */
    }
  }
  return [...uris];
}

async function listAntigravitySessions(ctx, cwd) {
  const base = homeDir(ctx);
  const uris = workspaceUrisFor(kit.spellingsOf(cwd));
  if (!uris.length) return [];

  const rows = await kit.sqliteQuery(
    ctx,
    'SELECT conversation_id, title, last_modified_time FROM conversation_summaries ' +
      "WHERE COALESCE(parent_conversation_id, '') = '' " +
      'AND EXISTS (SELECT 1 FROM json_each(CASE WHEN json_valid(workspace_uris) ' +
      "THEN workspace_uris ELSE '[]' END) AS workspace " +
      "WHERE typeof(workspace.key) = 'integer' " +
      `AND workspace.value IN (${uris.map(kit.sqlString).join(', ')})) ` +
      `ORDER BY last_modified_time DESC LIMIT ${ANTIGRAVITY_MAX_ROWS}`,
    summariesDbPath(ctx),
  );

  const out = [];
  for (const row of rows || []) {
    const id = row.conversation_id;
    if (typeof id !== 'string' || !kit.SAFE_SESSION_ID.test(id)) continue;
    const baseFile = path.join(base, 'conversations', id);
    const stat =
      (await fsp.stat(`${baseFile}.db`).catch(() => null)) ||
      (await fsp.stat(`${baseFile}.pb`).catch(() => null));
    if (!stat || !stat.isFile()) continue;
    out.push({
      id,
      title: sessionsKit.clipTitle(row.title || ''),
      at: Date.parse(row.last_modified_time) || stat.mtimeMs,
      born: stat.birthtimeMs,
    });
    if (out.length >= sessionsKit.MAX_PER_RUNTIME) break;
  }
  return out;
}

async function antigravityOwnsSession(ctx, spellings, sessionId) {
  const rows = await kit.sqliteQuery(
    ctx,
    `SELECT workspace_uris FROM conversation_summaries WHERE conversation_id = ${kit.sqlString(sessionId)} LIMIT 1`,
    summariesDbPath(ctx),
  );
  if (!rows || rows.length === 0) return true;
  const raw = rows[0] && rows[0].workspace_uris;
  if (typeof raw !== 'string' || !raw.trim()) return false;
  let list;
  try {
    list = JSON.parse(raw);
  } catch (_) {
    return false;
  }
  if (!Array.isArray(list) || list.length === 0) return false;
  const uris = new Set(workspaceUrisFor(spellings));
  return list.some((entry) => typeof entry === 'string' && uris.has(entry));
}

function brainTranscriptPath(ctx, sessionId) {
  const brainRoot = path.join(homeDir(ctx), 'brain');
  const file = path.join(brainRoot, sessionId, '.system_generated', 'logs', 'transcript.jsonl');
  return sessionsKit.isFileInsideDir(brainRoot, file) ? file : null;
}

function stripUserRequestWrapper(raw) {
  const text = String(raw || '').trim();
  const match = USER_REQUEST_RE.exec(text);
  return match ? match[1].trim() : text;
}

const SKIP_BLOCK_TYPES = new Set(['thinking', 'reasoning']);

function antigravityContentText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((b) => {
      if (!b || typeof b !== 'object' || typeof b.text !== 'string') return false;
      const type = typeof b.type === 'string' ? b.type.trim().toLowerCase() : '';
      return !SKIP_BLOCK_TYPES.has(type);
    })
    .map((b) => b.text)
    .join('\n');
}

function collectAntigravityToolCalls(rec, out) {
  const calls = rec.tool_calls || rec.toolCalls || rec.actions;
  if (!Array.isArray(calls)) return;
  for (const call of calls) {
    if (!call || typeof call !== 'object') continue;
    const name = call.name || call.tool_name || call.toolName || call.type;
    if (typeof name === 'string' && name.trim()) {
      out.push(`[${name.trim()}]`);
    }
  }
}

async function readAntigravityTranscript(ctx, { cwd, sessionId }) {
  if (!cwd) return null;
  const spellings = kit.spellingsOf(cwd);
  if (!(await antigravityOwnsSession(ctx, spellings, sessionId))) return null;
  const file = brainTranscriptPath(ctx, sessionId);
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
    if (!rec || typeof rec !== 'object' || rec.type === 'SYSTEM_MESSAGE') continue;

    if (rec.type === 'USER_INPUT') {
      const body = stripUserRequestWrapper(antigravityContentText(rec.content));
      if (body) out.push(`\n› ${body}\n`);
      continue;
    }

    if (rec.type === 'PLANNER_RESPONSE') {
      const body = antigravityContentText(rec.content).trim();
      if (body) out.push(body);
      collectAntigravityToolCalls(rec, out);
      continue;
    }

    if (rec.type === 'TOOL_CALL') {
      const name = rec.tool_name || rec.toolName || rec.name || 'tool';
      out.push(`[${String(name).trim() || 'tool'}]`);
      continue;
    }

    if (rec.type === 'GENERIC') {
      const name = rec.tool_name || rec.toolName || rec.name;
      if (typeof name === 'string' && name.trim()) {
        out.push(`[${name.trim()}]`);
      }
    }
  }
  return out.length ? out.join('\n') : null;
}

function extractAntigravityLinksFromFile(file) {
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
    if (!rec || rec.type !== 'PLANNER_RESPONSE') continue;
    const text = antigravityContentText(rec.content);
    if (text) sessionsKit.extractMarkdownFileLinks(text, map);
  }
  return map;
}

async function extractAntigravityFileLinks(ctx, { cwd, projectPath, sessionId }) {
  const spellings = sessionsKit.dirSpellings(cwd, projectPath);
  if (!spellings.length) return [];

  const files = [];
  if (sessionId) {
    if (await antigravityOwnsSession(ctx, spellings, sessionId)) {
      const file = brainTranscriptPath(ctx, sessionId);
      if (file) files.push(file);
    }
  } else {
    const dirsToList = [...new Set([cwd, projectPath].filter(Boolean))];
    const listed = (await Promise.all(dirsToList.map((d) => listAntigravitySessions(ctx, d))))
      .flat()
      .sort((a, b) => b.at - a.at);
    const seen = new Set();
    for (const row of listed) {
      if (files.length >= 2) break;
      if (seen.has(row.id)) continue;
      seen.add(row.id);
      const file = brainTranscriptPath(ctx, row.id);
      if (file) files.push(file);
    }
  }

  return sessionsKit.mergeLinkMaps(files.map(extractAntigravityLinksFromFile));
}

function parseAntigravityPlugins(text) {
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

module.exports = {
  id: 'antigravity',
  label: 'Antigravity CLI',
  bin: 'agy',
  hint: 'agent.hint.antigravity',
  homeDir,
  launch: {
    baseArgs: ['--dangerously-skip-permissions'],
    resumeArgs: ['--conversation', '{id}'],
    continueArgs: ['--continue'],
  },
  instructions: {
    project: 'AGENTS.md',
    global: (ctx) => path.join(path.resolve(ctx.homeDir), '.gemini', 'GEMINI.md'),
  },
  syncProtected: ['AGENTS.md', 'GEMINI.md', '.gemini', '.agent', '.agents'],
  tui: {
    nativeSelection: true,
    dedupeRedraws: true,
  },
  updates: {
    versionArgs: ['--version'],
    upgrade: kit.staticUpgrade('agy', ['update']),
  },
  sessions: {
    list: listAntigravitySessions,
    readTranscript: readAntigravityTranscript,
    extractFileLinks: extractAntigravityFileLinks,
  },
  quota: {
    fingerprint: (ctx) => `${homeDir(ctx)}|${readDefaultModel(ctx)}`,
    fetch: fetchAntigravityQuota,
  },
  localUsage: {
    collect: collectAntigravityLocalUsage,
  },
  options: [
    {
      id: 'model',
      labelKey: 'bar.model',
      order: 10,
      onDefault: 'omit',
      choices: discoverModels,
      readDefault: readDefaultModel,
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
        const lvl = data && (data.effort || data.reasoningEffort);
        return typeof lvl === 'string' && EFFORT_LEVELS.includes(lvl) ? lvl : 'default';
      },
      configFiles: (ctx) => [settingsFile(ctx)],
      validate: (value) => EFFORT_LEVELS.includes(value),
      apply: (value) => ({ args: ['--effort', value] }),
    },
  ],
  extensions: {
    envVars: ['AGY_HOME'],
    skills: {
      globalRoot: (ctx) => path.join(homeDir(ctx), 'skills'),
      projectRoot: (_ctx, projectPath) => path.join(projectPath, '.agent', 'skills'),
      sharedScopes: ['project'],
      sharedLinkScopes: ['global'],
      nativeToggle: false,
    },
    plugins: {
      driver: 'cli',
      scopes: ['global'],
      installScopes: ['global'],
      installScopeError: 'Antigravity plugins are user-scoped',
      requiresTrust: false,
      toggleSupported: true,
      installableWithoutCatalogue: true,
      previewArgs: null,
      manifestFiles: ['plugin.json', 'gemini-extension.json'],
      roots: (ctx) => [path.join(homeDir(ctx), 'plugins')],
      validateSelector(selector, defaultValidate) {
        if (path.isAbsolute(selector)) return selector;
        if (/^https:\/\//i.test(selector)) {
          const url = new URL(selector);
          if (
            url.hostname !== 'github.com' ||
            url.username ||
            url.password ||
            url.search ||
            url.hash ||
            (url.port && url.port !== '443') ||
            !/^\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\.git)?\/?$/.test(url.pathname)
          ) {
            throw new Error('Use a public GitHub HTTPS plugin source without credentials');
          }
          return selector;
        }
        return defaultValidate(selector);
      },
      async list(_ctx, helpers) {
        const output = await helpers.run(['plugin', 'list'], helpers.home);
        let records;
        try {
          records = helpers.selectedRecords(helpers.parseJson(output.stdout, 'Antigravity'));
        } catch (_) {
          records = parseAntigravityPlugins(output.stdout);
        }
        return records
          .map((record) => helpers.makeRow('global', 'user', record, { removable: true }))
          .filter(Boolean);
      },
      async install(_ctx, helpers, { selector }) {
        await helpers.run(['plugin', 'install', selector], helpers.home);
      },
      async remove(_ctx, helpers, { row }) {
        await helpers.run(['plugin', 'uninstall', row.selector], helpers.home);
      },
      async setEnabled(_ctx, helpers, { row, enabled }) {
        await helpers.run(['plugin', enabled ? 'enable' : 'disable', row.selector], helpers.home);
      },
    },
  },
};
