const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const kit = require('../kit');
const sessionsKit = require('../sessions-kit');

const EFFORT_LEVELS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'ultra'];
const EFFORT_CHOICES = [kit.DEFAULT_CHOICE, ...EFFORT_LEVELS.map((id) => kit.optionChoice(id))];

const DAY_DIRS_LIMIT = 14;
const MAX_ROLLOUT_FILES = 80;
const SCAN_CAP_BYTES = 512 * 1024;
const CODEX_MAX_DAYS = 90;
const CODEX_MAX_FILES = 300;
const CODEX_LINK_SCAN_DAYS = 3;
const CODEX_LINK_SCAN_FILES = 20;
const CODEX_ID = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/;

function homeDir(ctx) {
  return kit.resolveEnvDir(ctx, 'CODEX_HOME', '.codex');
}

function configFile(ctx) {
  return path.join(homeDir(ctx), 'config.toml');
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

function extractModelsFromText(text) {
  const out = new Set();
  const re = /"model":"([^"]+)"/g;
  let m;
  while ((m = re.exec(text))) {
    if (kit.SAFE_ID.test(m[1])) out.add(m[1]);
  }
  return [...out];
}

function collectRolloutFiles(sessionsRoot) {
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
        if (dirs.length >= DAY_DIRS_LIMIT) break;
      }
      if (dirs.length >= DAY_DIRS_LIMIT) break;
    }
    if (dirs.length >= DAY_DIRS_LIMIT) break;
  }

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
  syncProtected: ['AGENTS.md', '.codex', '.agents'],
  tui: {
    nativeSelection: false,
    dedupeRedraws: false,
    askingTitlePattern: /^\[\s*[!.]\s*\]\s*Action Required\b/,
    askingScreenPatterns: [/\bAllow Codex to run\b/],
  },
  sessions: {
    list: listCodexSessions,
    lookupTitles: lookupCodexTitles,
    readTranscript: readCodexTranscript,
    extractFileLinks: extractCodexFileLinks,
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
};
