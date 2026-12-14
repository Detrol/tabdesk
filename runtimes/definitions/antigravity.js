const fs = require('fs');
const path = require('path');
const kit = require('../kit');
const quotaKit = require('../quota-kit');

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
      manifestFiles: ['plugin.json'],
      roots: (ctx) => [path.join(homeDir(ctx), 'plugins')],
    },
  },
};
