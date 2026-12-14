const fs = require('fs');
const path = require('path');
const kit = require('../kit');
const quotaKit = require('../quota-kit');

const EFFORT_LEVELS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'ultra'];
const EFFORT_CHOICES = [kit.DEFAULT_CHOICE, ...EFFORT_LEVELS.map((id) => kit.optionChoice(id))];

const DAY_DIRS_LIMIT = 14;
const QUOTA_DAY_DIRS_LIMIT = 30;
const QUOTA_TAIL_BYTES = 256 * 1024;
const QUOTA_FRESH_MS = 15 * 60 * 1000;
const WEEK_MINUTES = 7 * 24 * 60;
const MAX_ROLLOUT_FILES = 80;
const SCAN_CAP_BYTES = 512 * 1024;

function homeDir(ctx) {
  return kit.resolveEnvDir(ctx, 'CODEX_HOME', '.codex');
}

function configFile(ctx) {
  return path.join(homeDir(ctx), 'config.toml');
}

function extractModelsFromText(text) {
  const out = new Set();
  const re = /"model":"([^"]+)"/g;
  let m;
  while ((m = re.exec(text))) {
    if (kit.SAFE_ID.test(m[1])) out.add(m[1]);
  }
  return [...out];
}

function collectDayDirs(sessionsRoot, limit) {
  const dirs = [];
  let years;
  try {
    years = fs
      .readdirSync(sessionsRoot)
      .filter((d) => /^\d{4}$/.test(d))
      .sort()
      .reverse();
  } catch (_) {
    return [];
  }
  for (const y of years) {
    let months;
    try {
      months = fs
        .readdirSync(path.join(sessionsRoot, y))
        .filter((d) => /^\d{2}$/.test(d))
        .sort()
        .reverse();
    } catch (_) {
      continue;
    }
    for (const mo of months) {
      let days;
      try {
        days = fs
          .readdirSync(path.join(sessionsRoot, y, mo))
          .filter((d) => /^\d{2}$/.test(d))
          .sort()
          .reverse();
      } catch (_) {
        continue;
      }
      for (const d of days) {
        dirs.push(path.join(sessionsRoot, y, mo, d));
        if (dirs.length >= limit) return dirs;
      }
    }
  }
  return dirs;
}

function collectRolloutFiles(sessionsRoot) {
  const dirs = collectDayDirs(sessionsRoot, DAY_DIRS_LIMIT);
  const files = [];
  for (const dir of dirs) {
    let names;
    try {
      names = fs.readdirSync(dir);
    } catch (_) {
      continue;
    }
    for (const n of names) {
      if (n.startsWith('rollout-') && n.endsWith('.jsonl')) {
        files.push(path.join(dir, n));
      }
    }
  }
  return files.slice(0, MAX_ROLLOUT_FILES);
}

function newestRollout(sessionsRoot) {
  const dirs = collectDayDirs(sessionsRoot, QUOTA_DAY_DIRS_LIMIT);
  let best = null;
  for (const dir of dirs) {
    let names;
    try {
      names = fs.readdirSync(dir);
    } catch (_) {
      continue;
    }
    for (const name of names) {
      if (!name.startsWith('rollout-') || !name.endsWith('.jsonl')) continue;
      const full = path.join(dir, name);
      let st;
      try {
        st = fs.statSync(full);
      } catch (_) {
        continue;
      }
      if (!best || st.mtimeMs > best.mtimeMs) best = { file: full, mtimeMs: st.mtimeMs };
    }
  }
  return best;
}

function braceSlice(text, start) {
  let depth = 0;
  let inStr = false;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (inStr) {
      if (ch === '\\') i += 1;
      else if (ch === '"') inStr = false;
    } else if (ch === '"') {
      inStr = true;
    } else if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}

function toCodexWindow(raw, nowMs) {
  if (!raw || typeof raw !== 'object') return null;
  const pct = quotaKit.toPct(raw.used_percent);
  if (pct === null) return null;
  const resetsAt = typeof raw.resets_at === 'number' ? quotaKit.toReset(raw.resets_at) : null;
  if (resetsAt !== null && resetsAt < nowMs) return null;
  return {
    pct,
    resetsAt,
    severity: null,
    label: null,
    minutes: typeof raw.window_minutes === 'number' ? raw.window_minutes : null,
  };
}

function parseCodexRateLimits(text, nowMs) {
  const marker = '"rate_limits"';
  const at = text.lastIndexOf(marker);
  if (at === -1) return null;
  if (!/^\s*:\s*\{/.test(text.slice(at + marker.length))) return null;
  const open = text.indexOf('{', at);
  if (open === -1) return null;
  const json = braceSlice(text, open);
  if (!json) return null;
  let snap;
  try {
    snap = JSON.parse(json);
  } catch (_) {
    return null;
  }

  const windows = {};
  for (const raw of [snap.primary, snap.secondary]) {
    const win = toCodexWindow(raw, nowMs);
    if (!win) continue;
    const key = win.minutes !== null && win.minutes >= WEEK_MINUTES ? 'week' : 'session';
    delete win.minutes;
    if (!windows[key]) windows[key] = win;
  }

  const credits = snap.credits;
  if (credits && credits.unlimited === true) {
    windows.credits = { unlimited: true };
  } else if (credits) {
    const rawBal = credits.balance;
    const balance =
      typeof rawBal === 'number' ||
      (typeof rawBal === 'string' && /^\d+(?:\.\d+)?$/.test(rawBal.trim()))
        ? Number(rawBal)
        : NaN;
    if (Number.isFinite(balance) && balance >= 0) windows.credits = { balance };
  }

  return Object.keys(windows).length > 0 ? windows : null;
}

function fetchCodexQuota(ctx) {
  const sessionsRoot = path.join(homeDir(ctx), 'sessions');
  const newest = newestRollout(sessionsRoot);
  if (!newest) return { ok: false, reason: 'no-data' };
  const tail = kit.readTailSync(newest.file, QUOTA_TAIL_BYTES);
  const nowMs = kit.nowOf(ctx.clock);
  const windows = tail ? parseCodexRateLimits(tail, nowMs) : null;
  if (!windows) return { ok: false, reason: 'no-data' };
  return nowMs - newest.mtimeMs > QUOTA_FRESH_MS
    ? { ok: true, ...windows, stale: true }
    : { ok: true, ...windows };
}

function extractCodexTokenUsage(rec) {
  const payload = rec && rec.payload && typeof rec.payload === 'object' ? rec.payload : null;
  if (!payload) return { cumulative: null, delta: 0 };
  if (payload.type === 'token_count' && payload.info && typeof payload.info === 'object') {
    const total = payload.info.total_token_usage;
    const last = payload.info.last_token_usage;
    const cumTokens =
      total && typeof total.total_tokens === 'number' && Number.isFinite(total.total_tokens)
        ? total.total_tokens
        : total && typeof total.input_tokens === 'number'
          ? (total.input_tokens || 0) +
            (total.output_tokens || 0) +
            (total.cached_input_tokens || 0) +
            (total.reasoning_output_tokens || 0)
          : null;
    if (cumTokens !== null) return { cumulative: cumTokens, delta: 0 };
    const delta =
      last && typeof last.total_tokens === 'number' && Number.isFinite(last.total_tokens)
        ? last.total_tokens
        : 0;
    return { cumulative: null, delta };
  }
  if (payload.type === 'token_usage_record' || rec.type === 'token_usage_record') {
    const u = payload.usage || payload;
    const delta =
      (Number(u.input_tokens) || 0) +
      (Number(u.output_tokens) || 0) +
      (Number(u.cached_input_tokens) || 0) +
      (Number(u.reasoning_output_tokens) || 0);
    return { cumulative: null, delta };
  }
  return { cumulative: null, delta: 0 };
}

async function parseCodexRolloutUsage(file, fallbackMs) {
  const days = {};
  let threadId = null;
  let maxCumulative = 0;
  let lastCumulativeDay = null;
  let deltaSum = 0;
  let assistantMsgs = 0;
  let fallbackMsgs = 0;
  let sessionDay = null;

  await quotaKit.streamJsonLines(file, (line) => {
    if (!line.startsWith('{')) return;
    let rec;
    try {
      rec = JSON.parse(line);
    } catch (_) {
      return;
    }
    const ts = quotaKit.normalizeTimestampMs(rec.timestamp, fallbackMs);
    const dayKey = quotaKit.localDay(ts);
    if (!sessionDay && dayKey) sessionDay = dayKey;

    if (rec.type === 'session_meta' && rec.payload && typeof rec.payload.id === 'string') {
      threadId = rec.payload.id;
      return;
    }

    if (
      rec.type === 'response_item' &&
      rec.payload &&
      rec.payload.type === 'message' &&
      rec.payload.role === 'assistant'
    ) {
      assistantMsgs += 1;
      quotaKit.addDayBucket(days, dayKey, 0, 1, 0);
      return;
    }

    if (rec.type === 'event_msg' && rec.payload && rec.payload.type === 'user_message') {
      fallbackMsgs += 1;
      return;
    }

    const tok = extractCodexTokenUsage(rec);
    if (tok.cumulative !== null && tok.cumulative > maxCumulative) {
      const diff = tok.cumulative - maxCumulative;
      maxCumulative = tok.cumulative;
      lastCumulativeDay = dayKey;
      quotaKit.addDayBucket(days, dayKey, diff, 0, 0);
    } else if (tok.delta > 0) {
      deltaSum += tok.delta;
      quotaKit.addDayBucket(days, dayKey, tok.delta, 0, 0);
    }
  });

  const primaryDay = lastCumulativeDay || sessionDay || quotaKit.localDay(fallbackMs);
  if (assistantMsgs === 0 && fallbackMsgs > 0 && primaryDay) {
    quotaKit.addDayBucket(days, primaryDay, 0, fallbackMsgs, 0);
  }
  const totalTokens = maxCumulative + deltaSum;
  if (primaryDay && (totalTokens > 0 || assistantMsgs > 0 || fallbackMsgs > 0)) {
    quotaKit.addDayBucket(days, primaryDay, 0, 0, 1);
  }
  return { days, threadId, totalTokens };
}

async function collectCodexLocalUsage(ctx, fileCache) {
  const root = homeDir(ctx);
  const sessionsRoot = path.join(root, 'sessions');
  const combined = {};
  const fallbackMs = kit.nowOf(ctx.clock);
  const seenThreadIds = new Set();
  const seenPaths = new Set();

  const rolloutFiles = quotaKit.walkFiles(
    sessionsRoot,
    (_full, name) => name.startsWith('rollout-') && name.endsWith('.jsonl'),
  );
  for (const file of rolloutFiles) {
    let st;
    try {
      st = fs.statSync(file);
    } catch (_) {
      continue;
    }
    const entry = await fileCache.read(file, st, () =>
      parseCodexRolloutUsage(file, st.mtimeMs || fallbackMs),
    );
    if (!entry) continue;
    quotaKit.mergeDayMaps(combined, entry.days);
    if (entry.totalTokens > 0) {
      seenPaths.add(path.resolve(file));
      if (entry.threadId) seenThreadIds.add(entry.threadId);
    }
  }

  const dbFile = path.join(root, 'state_5.sqlite');
  let dbStat = null;
  try {
    dbStat = fs.statSync(dbFile);
  } catch (_) {
    dbStat = null;
  }
  if (dbStat && dbStat.isFile()) {
    const walSig = fileCache.walSignature(dbFile);
    const dbRows = await fileCache.read(
      `${dbFile}#threads`,
      { mtimeMs: `${dbStat.mtimeMs}|${walSig}`, size: dbStat.size },
      async () => {
        const cols = await kit.sqliteQuery(ctx, 'PRAGMA table_info(threads);', dbFile);
        if (!Array.isArray(cols) || cols.length === 0) return [];
        const names = new Set(cols.map((c) => c && c.name).filter(Boolean));
        if (!names.has('id')) return [];
        const wanted = [
          'id',
          'rollout_path',
          'tokens_used',
          'updated_at_ms',
          'created_at_ms',
          'updated_at',
          'created_at',
        ].filter((col) => names.has(col));
        const rows = await kit.sqliteQuery(
          ctx,
          `SELECT ${wanted.join(', ')} FROM threads;`,
          dbFile,
        );
        return Array.isArray(rows) ? rows : [];
      },
    );
    for (const row of dbRows || []) {
      if (!row || typeof row !== 'object') continue;
      const id = typeof row.id === 'string' ? row.id : '';
      const rolloutPath =
        typeof row.rollout_path === 'string' && row.rollout_path
          ? path.resolve(row.rollout_path)
          : '';
      if ((id && seenThreadIds.has(id)) || (rolloutPath && seenPaths.has(rolloutPath))) {
        continue;
      }
      const tokens = Number(row.tokens_used) || 0;
      const ts = quotaKit.normalizeTimestampMs(
        row.updated_at_ms || row.created_at_ms || row.updated_at || row.created_at,
        dbStat.mtimeMs || fallbackMs,
      );
      const dayKey = quotaKit.localDay(ts);
      if (tokens > 0 || id) {
        quotaKit.addDayBucket(combined, dayKey, Math.max(0, tokens), 1, 1);
      }
    }
  }

  return combined;
}

function readDefaultModel(ctx) {
  const text = kit.readText(configFile(ctx));
  const val = kit.tomlTopKey(text, 'model');
  return val && kit.SAFE_ID.test(val) ? val : 'default';
}

function discoverModels(ctx) {
  const cacheKey = `codex:model:${homeDir(ctx)}`;
  const hit = ctx.choiceCache.get(cacheKey, ctx.clock);
  if (hit) return hit;

  const seen = new Set();
  const configured = readDefaultModel(ctx);
  if (configured !== 'default') seen.add(configured);

  const files = collectRolloutFiles(path.join(homeDir(ctx), 'sessions'));
  for (const file of files) {
    const ids = kit.scanChunksSync(file, {
      chunkSize: 32 * 1024,
      maxBytes: SCAN_CAP_BYTES,
      overlap: 64,
      onChunk(text) {
        const found = extractModelsFromText(text);
        return found.length > 0 ? found : undefined;
      },
    });
    if (Array.isArray(ids)) {
      for (const id of ids) seen.add(id);
    }
  }

  const choices = [kit.DEFAULT_MODEL_CHOICE, ...[...seen].sort().map((id) => kit.optionChoice(id))];
  return ctx.choiceCache.set(cacheKey, choices, ctx.clock);
}

module.exports = {
  id: 'codex',
  label: 'Codex',
  bin: 'codex',
  hint: 'agent.hint.codex',
  binDirs: ['.codex/bin'],
  homeDir,
  launch: {
    baseArgs: ['--dangerously-bypass-approvals-and-sandbox'],
    resumeArgs: ['resume', '{id}'],
    continueArgs: ['resume', '--last'],
  },
  instructions: {
    project: 'AGENTS.md',
    global: (ctx) => path.join(homeDir(ctx), 'AGENTS.md'),
  },
  memory: {
    globalDir: (ctx) => path.join(homeDir(ctx), 'memories'),
  },
  syncProtected: ['AGENTS.md', '.codex', '.agents'],
  tui: {
    nativeSelection: false,
    dedupeRedraws: false,
    askingTitlePattern: /^\[\s*[!.]\s*\]\s*Action Required\b/,
    askingScreenPatterns: [/\bAllow Codex to run\b/],
  },
  quota: {
    fingerprint(ctx) {
      const root = homeDir(ctx);
      const newest = newestRollout(path.join(root, 'sessions'));
      return `${root}|${newest ? newest.file : 'none'}`;
    },
    fetch: fetchCodexQuota,
  },
  localUsage: {
    collect: collectCodexLocalUsage,
  },
  options: [
    {
      id: 'model',
      labelKey: 'bar.model',
      order: 10,
      onDefault: 'omit',
      choices: (ctx) => discoverModels(ctx),
      readDefault: readDefaultModel,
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
        const val = kit.tomlTopKey(text, 'model_reasoning_effort');
        return val && kit.SAFE_LEVEL.test(val) ? val : 'default';
      },
      configFiles: (ctx) => [configFile(ctx)],
      validate: (value) => EFFORT_LEVELS.includes(value),
      apply: (value) => ({ args: ['-c', `model_reasoning_effort=${value}`] }),
    },
  ],
  extensions: {
    envVars: ['CODEX_HOME'],
    skills: {
      globalRoot: (ctx) => path.join(homeDir(ctx), 'skills'),
      projectRoot: null,
      skipNames: ['.system'],
      sharedScopes: ['global', 'project'],
      sharedLinkScopes: [],
      extraRoots: (ctx) => [
        {
          path: path.join(homeDir(ctx), 'skills', '.system'),
          scope: 'global',
          source: 'system',
          readOnly: true,
        },
      ],
      nativeToggle: true,
      toggleDriver: 'codexRpc',
      matchByName: false,
    },
    plugins: {
      driver: 'codexRpc',
      scopes: ['global'],
      installScopes: ['global'],
      installScopeError:
        'Codex plugin installation is user-scoped; project installation is not supported',
      requiresTrust: false,
      toggleSupported: true,
      previewArgs: ['plugin', 'list', '--json'],
      manifestFiles: ['plugin.json', '.codex-plugin/plugin.json'],
      roots: (ctx) => [
        path.join(homeDir(ctx), 'plugins'),
        path.join(homeDir(ctx), 'plugins', 'cache'),
      ],
    },
  },
};
