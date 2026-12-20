const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const kit = require('../kit');
const quotaKit = require('../quota-kit');
const sessionsKit = require('../sessions-kit');

const CODEX_MAX_DAYS = 90;
const CODEX_MAX_FILES = 300;
const CODEX_LINK_SCAN_DAYS = 3;
const CODEX_LINK_SCAN_FILES = 20;
const CODEX_ID = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/;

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

function stateDbPath(ctx) {
  return path.join(homeDir(ctx), 'state_5.sqlite');
}

function sessionsDirPath(ctx) {
  return path.join(homeDir(ctx), 'sessions');
}

function codexMeta(firstLine) {
  const cwd = /"cwd":"((?:[^"\\]|\\.)*)"/.exec(firstLine);
  if (!cwd) return null;
  const originator = /"originator":"([^"]*)"/.exec(firstLine);
  return {
    cwd: sessionsKit.unquoteJsonString(cwd[1]),
    originator: originator ? originator[1] : null,
    skip:
      /"thread_source":"subagent"/.test(firstLine) ||
      (originator ? originator[1] === 'codex_exec' : false),
  };
}

function codexPrompt(value) {
  const prompt = typeof value === 'string' ? value.trim() : '';
  if (
    !prompt ||
    prompt.startsWith('# AGENTS.md instructions for ') ||
    prompt.startsWith('<environment_context>')
  ) {
    return null;
  }
  return prompt;
}

function codexTitle(text) {
  for (const raw of text.split('\n')) {
    let record;
    try {
      record = JSON.parse(raw);
    } catch (_) {
      continue;
    }
    const payload = record && record.payload;
    if (record.type === 'event_msg' && payload && payload.type === 'user_message') {
      const prompt = codexPrompt(payload.message);
      if (prompt) return sessionsKit.clipTitle(prompt);
      continue;
    }
    if (
      record.type !== 'response_item' ||
      !payload ||
      payload.type !== 'message' ||
      payload.role !== 'user' ||
      !Array.isArray(payload.content)
    ) {
      continue;
    }
    const prompt = payload.content
      .filter((item) => item && item.type === 'input_text' && typeof item.text === 'string')
      .map((item) => codexPrompt(item.text))
      .find(Boolean);
    if (prompt) return sessionsKit.clipTitle(prompt);
  }
  return null;
}

async function listDayDirs(root, maxDays) {
  const out = [];
  for (const year of (await sessionsKit.numericSubdirs(root)).sort().reverse()) {
    for (const month of (await sessionsKit.numericSubdirs(path.join(root, year)))
      .sort()
      .reverse()) {
      const dir = path.join(root, year, month);
      for (const day of (await sessionsKit.numericSubdirs(dir)).sort().reverse()) {
        out.push(path.join(dir, day));
        if (out.length >= maxDays) return out;
      }
    }
  }
  return out;
}

async function indexedCodexSessions(ctx, cwd) {
  const database = stateDbPath(ctx);
  const dirs = kit.spellingsOf(cwd).map(kit.sqlString).join(', ');
  const sql =
    'SELECT id, title, first_user_message, created_at, updated_at, ' +
    'created_at_ms, updated_at_ms, recency_at_ms FROM threads ' +
    `WHERE cwd IN (${dirs}) AND archived = 0 ` +
    "AND source NOT IN ('exec', 'codex_exec', 'mcp') " +
    'AND source NOT LIKE \'{"subagent"%\' ' +
    "AND COALESCE(thread_source, '') <> 'subagent' " +
    'ORDER BY COALESCE(NULLIF(recency_at_ms, 0), NULLIF(updated_at_ms, 0), updated_at * 1000) DESC ' +
    `LIMIT ${sessionsKit.MAX_PER_RUNTIME}`;
  const rows = await kit.sqliteQuery(ctx, sql, database);
  if (!rows) return null;

  const out = [];
  for (const row of rows) {
    const id = String(row.id || '');
    if (!kit.SAFE_SESSION_ID.test(id)) continue;
    const titleRaw = String(row.title || row.first_user_message || '').trim();
    const at =
      Number(row.recency_at_ms) || Number(row.updated_at_ms) || Number(row.updated_at) * 1000 || 0;
    const born = Number(row.created_at_ms) || Number(row.created_at) * 1000 || 0;
    out.push({ id, title: sessionsKit.clipTitle(titleRaw), at, born });
  }
  return out;
}

async function rolloutCodexSessions(ctx, cwd) {
  const spellings = kit.spellingsOf(cwd);
  const base = sessionsDirPath(ctx);
  const out = [];
  let opened = 0;

  for (const day of await listDayDirs(base, CODEX_MAX_DAYS)) {
    if (out.length >= sessionsKit.MAX_PER_RUNTIME || opened >= CODEX_MAX_FILES) break;
    let names;
    try {
      names = await fsp.readdir(day);
    } catch (_) {
      continue;
    }
    for (const name of names
      .filter((n) => CODEX_ID.test(n))
      .sort()
      .reverse()) {
      if (out.length >= sessionsKit.MAX_PER_RUNTIME || opened >= CODEX_MAX_FILES) break;
      opened += 1;
      const file = path.join(day, name);
      const head = await kit.readHead(file, sessionsKit.META_BYTES);
      const nl = head.indexOf('\n');
      const meta = codexMeta(nl > 0 ? head.slice(0, nl) : head);
      if (!meta || meta.skip || !spellings.includes(meta.cwd)) continue;

      const [body, st] = await Promise.all([
        kit.readHead(file, sessionsKit.HEAD_BYTES),
        fsp.stat(file).catch(() => null),
      ]);
      out.push({
        id: CODEX_ID.exec(name)[1],
        title: codexTitle(body),
        at: st ? st.mtimeMs : 0,
        born: st ? st.birthtimeMs : 0,
      });
    }
  }
  return out;
}

async function listCodexSessions(ctx, cwd) {
  const indexed = await indexedCodexSessions(ctx, cwd);
  if (indexed !== null) return indexed;
  return rolloutCodexSessions(ctx, cwd);
}

async function lookupCodexTitles(ctx, ids) {
  const out = new Map();
  if (!ids.length) return out;
  const rows = await kit.sqliteQuery(
    ctx,
    'SELECT id, title, first_user_message FROM threads ' +
      `WHERE id IN (${ids.map(kit.sqlString).join(', ')})`,
    stateDbPath(ctx),
  );
  for (const row of rows || []) {
    const id = String(row.id || '');
    const title = sessionsKit.clipTitle(row.title || row.first_user_message || '');
    if (kit.SAFE_SESSION_ID.test(id) && title) out.set(id, title);
  }
  return out;
}

async function findCodexRolloutForSession(ctx, spellings, sessionId) {
  const sessionsDir = sessionsDirPath(ctx);
  const rows = await kit.sqliteQuery(
    ctx,
    `SELECT rollout_path, cwd FROM threads WHERE id = ${kit.sqlString(sessionId)} LIMIT 1`,
    stateDbPath(ctx),
  );
  if (rows && rows.length > 0) {
    const row = rows[0];
    if (row.cwd && spellings.length && !spellings.includes(row.cwd)) return null;
    if (row.rollout_path && sessionsKit.isFileInsideDir(sessionsDir, row.rollout_path)) {
      return row.rollout_path;
    }
  }

  for (const day of await listDayDirs(sessionsDir, CODEX_MAX_DAYS)) {
    let names;
    try {
      names = await fsp.readdir(day);
    } catch (_) {
      continue;
    }
    const match = names.find((n) => n.endsWith('.jsonl') && n.includes(sessionId));
    if (!match) continue;
    const file = path.join(day, match);
    if (!sessionsKit.isFileInsideDir(sessionsDir, file)) continue;
    const head = await kit.readHead(file, sessionsKit.META_BYTES);
    const nl = head.indexOf('\n');
    const meta = codexMeta(nl > 0 ? head.slice(0, nl) : head);
    if (meta && (meta.skip || (spellings.length && !spellings.includes(meta.cwd)))) return null;
    return file;
  }
  return null;
}

function extractCodexMessageText(content, role) {
  if (typeof content === 'string') {
    return role === 'user' ? codexPrompt(content) || '' : content.trim();
  }
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (!block || typeof block !== 'object' || typeof block.text !== 'string') continue;
    if (block.type === 'reasoning' || block.type === 'thinking') continue;
    if (role === 'user') {
      const prompt = codexPrompt(block.text);
      if (prompt) parts.push(prompt);
    } else {
      const trimmed = block.text.trim();
      if (trimmed) parts.push(trimmed);
    }
  }
  return parts.join('\n').trim();
}

function parseCodexTranscriptRecord(rec, state, out) {
  const payload = rec && rec.payload;
  if (!payload || typeof payload !== 'object') return;

  const pushUser = (text) => {
    if (!text || text === state.lastUser) return;
    state.lastUser = text;
    state.lastAssistant = null;
    out.push(`\n› ${text}\n`);
  };
  const pushAssistant = (text) => {
    if (!text || text === state.lastAssistant) return;
    state.lastAssistant = text;
    state.lastUser = null;
    out.push(text);
  };

  if (rec.type === 'event_msg') {
    if (payload.type === 'user_message') {
      pushUser(codexPrompt(payload.message));
    } else if (
      payload.type === 'item_completed' &&
      payload.item &&
      payload.item.type === 'AgentMessage' &&
      Array.isArray(payload.item.content)
    ) {
      pushAssistant(extractCodexMessageText(payload.item.content, 'assistant'));
    } else if (payload.type === 'agent_message' && typeof payload.message === 'string') {
      pushAssistant(payload.message.trim());
    }
    return;
  }

  if (rec.type !== 'response_item') return;
  if (payload.type === 'message') {
    if (payload.role === 'user') {
      pushUser(extractCodexMessageText(payload.content, 'user'));
    } else if (payload.role === 'assistant') {
      pushAssistant(extractCodexMessageText(payload.content, 'assistant'));
    }
    return;
  }
  if (
    payload.type === 'function_call' ||
    payload.type === 'custom_tool_call' ||
    payload.type === 'local_shell_call' ||
    payload.type === 'web_search_call'
  ) {
    const name = payload.name || payload.type.replace(/_call$/, '') || 'tool';
    out.push(`[${name}]`);
  }
}

async function readCodexTranscript(ctx, { cwd, sessionId }) {
  if (!cwd) return null;
  const spellings = kit.spellingsOf(cwd);
  const file = await findCodexRolloutForSession(ctx, spellings, sessionId);
  if (!file) return null;
  const raw = sessionsKit.readTailRaw(file, sessionsKit.MAX_TRANSCRIPT_BYTES);
  if (!raw) return null;

  const out = [];
  const state = { lastUser: null, lastAssistant: null };
  for (const line of raw.split('\n')) {
    if (!line.startsWith('{')) continue;
    let rec;
    try {
      rec = JSON.parse(line);
    } catch (_) {
      continue;
    }
    parseCodexTranscriptRecord(rec, state, out);
  }
  return out.length ? out.join('\n') : null;
}

function extractCodexLinksFromFile(file) {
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
    const payload = rec && rec.payload;
    if (!payload) continue;
    if (rec.type === 'event_msg') {
      if (
        payload.type === 'item_completed' &&
        payload.item &&
        payload.item.type === 'AgentMessage' &&
        Array.isArray(payload.item.content)
      ) {
        for (const block of payload.item.content) {
          if (block && typeof block.text === 'string') {
            sessionsKit.extractMarkdownFileLinks(block.text, map);
          }
        }
      } else if (
        payload.type === 'task_complete' &&
        typeof payload.last_agent_message === 'string'
      ) {
        sessionsKit.extractMarkdownFileLinks(payload.last_agent_message, map);
      } else if (payload.type === 'agent_message' && typeof payload.message === 'string') {
        sessionsKit.extractMarkdownFileLinks(payload.message, map);
      }
    } else if (
      rec.type === 'response_item' &&
      payload.type === 'message' &&
      payload.role === 'assistant' &&
      Array.isArray(payload.content)
    ) {
      for (const block of payload.content) {
        if (block && typeof block.text === 'string') {
          sessionsKit.extractMarkdownFileLinks(block.text, map);
        }
      }
    }
  }
  return map;
}

async function extractCodexFileLinks(ctx, { cwd, projectPath, sessionId }) {
  const spellings = sessionsKit.dirSpellings(cwd, projectPath);
  if (!spellings.length) return [];
  const sessionsDir = sessionsDirPath(ctx);
  const files = [];
  const addIfValid = (candidate) => {
    if (!candidate || files.includes(candidate)) return;
    if (sessionsKit.isFileInsideDir(sessionsDir, candidate)) files.push(candidate);
  };

  if (sessionId) {
    addIfValid(await findCodexRolloutForSession(ctx, spellings, sessionId));
  } else {
    const dirs = spellings.map(kit.sqlString).join(', ');
    const rows = await kit.sqliteQuery(
      ctx,
      'SELECT rollout_path FROM threads ' +
        `WHERE cwd IN (${dirs}) AND archived = 0 ` +
        "AND source NOT IN ('exec', 'codex_exec', 'mcp') " +
        'AND source NOT LIKE \'{"subagent"%\' ' +
        "AND COALESCE(thread_source, '') <> 'subagent' " +
        'ORDER BY COALESCE(NULLIF(recency_at_ms, 0), NULLIF(updated_at_ms, 0), updated_at * 1000) DESC ' +
        'LIMIT 2',
      stateDbPath(ctx),
    );
    if (rows !== null) {
      for (const row of rows) addIfValid(row && row.rollout_path);
    } else {
      const spellingSet = new Set(spellings);
      let opened = 0;
      for (const dayDir of await listDayDirs(sessionsDir, CODEX_LINK_SCAN_DAYS)) {
        if (files.length >= 2 || opened >= CODEX_LINK_SCAN_FILES) break;
        let names;
        try {
          names = (await fsp.readdir(dayDir))
            .filter((n) => n.endsWith('.jsonl'))
            .sort()
            .reverse();
        } catch (_) {
          continue;
        }
        for (const name of names) {
          if (files.length >= 2 || opened >= CODEX_LINK_SCAN_FILES) break;
          opened += 1;
          const file = path.join(dayDir, name);
          const head = await kit.readHead(file, sessionsKit.META_BYTES);
          const nl = head.indexOf('\n');
          const meta = codexMeta(nl > 0 ? head.slice(0, nl) : head);
          if (meta && !meta.skip && spellingSet.has(meta.cwd)) addIfValid(file);
        }
      }
    }
  }

  return sessionsKit.mergeLinkMaps(files.map(extractCodexLinksFromFile));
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
  updates: {
    versionArgs: ['--version'],
    check: kit.npmLatestCheck('@openai/codex'),
    upgrade: kit.staticUpgrade('codex', ['update']),
  },
  sessions: {
    list: listCodexSessions,
    lookupTitles: lookupCodexTitles,
    readTranscript: readCodexTranscript,
    extractFileLinks: extractCodexFileLinks,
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
    rpc: { bin: 'codex', args: ['app-server', '--stdio'], label: 'Codex' },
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
      async listNativeSkills(ctx, { projectPath, rpc, warn }) {
        if (typeof rpc !== 'function') return [];
        const cwd = projectPath || ctx.homeDir;
        try {
          const result = await rpc(
            'skills/list',
            { cwds: projectPath ? [projectPath] : [], forceReload: true },
            { cwd },
          );
          return (result?.data || [])
            .flatMap((entry) => entry.skills || [])
            .map((entry) => ({
              path: entry.path,
              name: entry.name,
              description: entry.description || '',
              scope: entry.scope === 'repo' ? 'project' : 'global',
              system: ['system', 'admin'].includes(entry.scope),
              pluginId: entry.pluginId || undefined,
              enabled: typeof entry.enabled === 'boolean' ? entry.enabled : null,
            }));
        } catch (error) {
          if (typeof warn === 'function')
            warn(`Codex skills could not be refreshed: ${error.message}`);
          return [];
        }
      },
      async setSkillEnabled(ctx, { skillPath, enabled, projectPath, rpc }) {
        if (typeof rpc !== 'function') throw new Error('Codex app-server is unavailable');
        const result = await rpc(
          'skills/config/write',
          { path: path.resolve(skillPath), enabled },
          { cwd: projectPath || ctx.homeDir },
        );
        const effective = result?.effectiveEnabled ?? result?.effective_enabled;
        if (effective !== undefined && effective !== enabled) {
          throw new Error('Codex did not apply the requested skill state');
        }
      },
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
      async list(_ctx, helpers) {
        const selectorOf = (record) => helpers.selectorFor(record) || String(record.name || '');
        const installed = await helpers.jsonInventory('global', ['plugin', 'list', '--json']);
        let projectStatus = new Map();
        if (helpers.project) {
          try {
            const effective = await helpers.jsonInventory('project', ['plugin', 'list', '--json']);
            projectStatus = new Map(
              effective.map((record) => [selectorOf(record), helpers.stateFor(record)]),
            );
          } catch (error) {
            helpers.warn(`Codex project plugin status could not be read: ${error.message}`);
          }
        }
        const rows = [];
        for (const record of installed) {
          if (record.installed === false || record.isInstalled === false) continue;
          const selector = selectorOf(record);
          if (!selector) continue;
          const globalEnabled = helpers.stateFor(record);
          const projectEnabled = projectStatus.get(selector);
          const changed =
            projectEnabled !== undefined &&
            projectEnabled !== null &&
            globalEnabled !== null &&
            projectEnabled !== globalEnabled;
          const row = helpers.makeRow('global', 'user', record, {
            selector,
            enabled:
              helpers.project && projectEnabled !== undefined && projectEnabled !== null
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
      },
      async install(_ctx, helpers, { selector }) {
        await helpers.run(['plugin', 'add', selector], helpers.home);
      },
      async remove(_ctx, helpers, { row }) {
        await helpers.run(['plugin', 'remove', row.selector], helpers.home);
      },
      async setEnabled(_ctx, helpers, { row, scope, enabled }) {
        if (scope !== 'global') {
          throw new Error(
            'Codex plugin enable state is user-scoped; project changes are not supported',
          );
        }
        if (helpers.project) {
          const selectorOf = (record) => helpers.selectorFor(record) || String(record.name || '');
          let overridden = false;
          try {
            const global = await helpers.jsonInventory('global', ['plugin', 'list', '--json']);
            const effective = await helpers.jsonInventory('project', ['plugin', 'list', '--json']);
            const globalRecord = global.find((item) => selectorOf(item) === row.selector);
            const projectRecord = effective.find((item) => selectorOf(item) === row.selector);
            overridden =
              Boolean(globalRecord) &&
              Boolean(projectRecord) &&
              helpers.stateFor(globalRecord) !== null &&
              helpers.stateFor(projectRecord) !== null &&
              helpers.stateFor(globalRecord) !== helpers.stateFor(projectRecord);
          } catch (error) {
            helpers.warn(`Codex project plugin status could not be checked: ${error.message}`);
          }
          if (overridden) {
            throw new Error(
              'Codex reports a different project-effective state; project plugin configuration cannot be changed here',
            );
          }
        }
        const key = row.pluginId || row.selector;
        if (!/^[A-Za-z0-9@._/-]+$/.test(key)) {
          throw new Error('Codex returned an unsafe plugin identifier');
        }
        const quoted = key.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
        if (typeof helpers.rpc !== 'function') {
          throw new Error('Codex configuration API is unavailable');
        }
        const result = await helpers.rpc(
          'config/value/write',
          {
            keyPath: `plugins."${quoted}".enabled`,
            value: enabled,
            mergeStrategy: 'upsert',
          },
          { cwd: helpers.home },
        );
        const status = String(result?.status || '');
        if (status === 'okOverridden') {
          throw new Error(
            result.overriddenMetadata?.message ||
              'Codex saved the user setting, but a higher-priority configuration overrides the effective plugin state',
          );
        }
        if (status !== 'ok') {
          throw new Error(result?.message || 'Codex did not confirm the plugin setting change');
        }
      },
    },
  },
};
