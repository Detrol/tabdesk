const fs = require('fs');
const path = require('path');
const kit = require('../kit');
const quotaKit = require('../quota-kit');
const sessionsKit = require('../sessions-kit');

function configDir(ctx) {
  const explicitDir = ctx && ctx.env && ctx.env.OPENCODE_CONFIG_DIR;
  if (typeof explicitDir === 'string' && explicitDir.trim()) {
    return kit.expandHome(ctx.homeDir, explicitDir);
  }
  const xdgConfig = kit.resolveEnvDir(ctx, 'XDG_CONFIG_HOME', '.config');
  return path.join(xdgConfig, 'opencode');
}

function configFile(ctx) {
  const explicit = ctx && ctx.env && ctx.env.OPENCODE_CONFIG;
  if (typeof explicit === 'string' && explicit.trim()) {
    return kit.expandHome(ctx.homeDir, explicit);
  }
  return path.join(configDir(ctx), 'opencode.json');
}

function dataDir(ctx) {
  const xdgData = kit.resolveEnvDir(ctx, 'XDG_DATA_HOME', '.local', 'share');
  return path.join(xdgData, 'opencode');
}

async function discoverModels(ctx) {
  const cacheKey = `opencode:model:${configDir(ctx)}`;
  const hit = ctx.choiceCache.get(cacheKey, ctx.clock);
  if (hit) return hit;

  const res = await ctx.execCli('opencode', ['models'], { timeout: 8000 });
  const models =
    res.ok && res.stdout
      ? String(res.stdout)
          .split('\n')
          .map((line) => line.trim())
          .filter((line) => line && kit.SAFE_ID.test(line))
          .map((id) => kit.optionChoice(id))
      : [];
  const choices = [kit.DEFAULT_MODEL_CHOICE, ...models];
  return ctx.choiceCache.set(cacheKey, choices, ctx.clock);
}

async function collectOpencodeLocalUsage(ctx, fileCache) {
  const dbFile = path.join(dataDir(ctx), 'opencode.db');
  let st = null;
  try {
    st = fs.statSync(dbFile);
  } catch (_) {
    st = null;
  }
  if (!st || !st.isFile()) return {};

  const fallbackMs = kit.nowOf(ctx.clock);
  const walSig = fileCache.walSignature(dbFile);
  return fileCache.read(
    `${dbFile}#usage`,
    { mtimeMs: `${st.mtimeMs}|${walSig}`, size: st.size },
    async () => {
      const days = {};
      const sessCols = await kit.sqliteQuery(ctx, 'PRAGMA table_info(session);', dbFile);
      if (!Array.isArray(sessCols) || sessCols.length === 0) return days;
      const colNames = new Set(sessCols.map((c) => c && c.name).filter(Boolean));
      const tokenCols = [
        'tokens_input',
        'tokens_output',
        'tokens_reasoning',
        'tokens_cache_read',
        'tokens_cache_write',
      ].filter((col) => colNames.has(col));
      const selectCols = ['id', 'time_created', 'time_updated', ...tokenCols].filter((col) =>
        colNames.has(col),
      );
      if (selectCols.length === 0) return days;

      const sessions = await kit.sqliteQuery(
        ctx,
        `SELECT ${selectCols.join(', ')} FROM session;`,
        dbFile,
      );
      if (!Array.isArray(sessions) || sessions.length === 0) return days;

      // Check optional message table for exact message counts
      const msgCols = await kit.sqliteQuery(ctx, 'PRAGMA table_info(message);', dbFile);
      const msgColNames = new Set(
        Array.isArray(msgCols) ? msgCols.map((c) => c && c.name).filter(Boolean) : [],
      );
      let msgRows = null;
      if (msgColNames.has('id')) {
        const msgSelect = ['id', 'time_created'].filter((c) => msgColNames.has(c));
        msgRows = await kit.sqliteQuery(
          ctx,
          `SELECT ${msgSelect.join(', ')} FROM message;`,
          dbFile,
        );
      }
      const hasMessageRows = Array.isArray(msgRows) && msgRows.length > 0;

      for (const row of sessions) {
        if (!row || typeof row !== 'object') continue;
        let tokens = 0;
        for (const col of tokenCols) {
          tokens += Math.max(0, Number(row[col]) || 0);
        }
        const ts = quotaKit.normalizeTimestampMs(
          row.time_updated || row.time_created,
          st.mtimeMs || fallbackMs,
        );
        const dayKey = quotaKit.localDay(ts);
        quotaKit.addDayBucket(days, dayKey, tokens, hasMessageRows ? 0 : 1, 1);
      }

      if (hasMessageRows) {
        for (const msg of msgRows) {
          if (!msg || typeof msg !== 'object') continue;
          const ts = quotaKit.normalizeTimestampMs(msg.time_created, st.mtimeMs || fallbackMs);
          const dayKey = quotaKit.localDay(ts);
          quotaKit.addDayBucket(days, dayKey, 0, 1, 0);
        }
      }

      return days;
    },
  );
}

function opencodeDbPath(ctx) {
  return path.join(dataDir(ctx), 'opencode.db');
}

function queryOpencode(ctx, sql) {
  return kit.sqliteQuery(ctx, sql, opencodeDbPath(ctx), {
    bin: 'opencode',
    args: ['db', '--format', 'json', sql],
    timeout: 15000,
  });
}

async function listOpencodeSessions(ctx, cwd) {
  const spellings = kit.spellingsOf(cwd);
  if (!spellings.length) return [];
  const dirs = spellings.map(kit.sqlString).join(', ');
  const sql =
    'SELECT id, title, time_created, time_updated FROM session ' +
    `WHERE directory IN (${dirs}) ` +
    'AND parent_id IS NULL ' +
    'AND time_archived IS NULL ' +
    'ORDER BY time_updated DESC ' +
    `LIMIT ${sessionsKit.MAX_PER_RUNTIME}`;
  const rows = await queryOpencode(ctx, sql);
  if (!rows) return [];

  const out = [];
  for (const row of rows) {
    const id = String(row.id || '');
    if (!kit.SAFE_SESSION_ID.test(id)) continue;
    out.push({
      id,
      title: sessionsKit.clipTitle(row.title || ''),
      at: Number(row.time_updated) || 0,
      born: Number(row.time_created) || 0,
    });
  }
  return out;
}

async function opencodeSessionParts(ctx, spellings, sessionId) {
  const idSql = kit.sqlString(sessionId);
  const meta = await queryOpencode(
    ctx,
    `SELECT directory FROM session WHERE id = ${idSql} LIMIT 1`,
  );
  if (!meta || !meta.length) return null;
  const directory = meta[0].directory;
  if (directory && spellings.length && !spellings.includes(directory)) return null;

  return queryOpencode(
    ctx,
    'SELECT m.data AS message, p.data AS part ' +
      'FROM message m ' +
      'JOIN part p ON p.message_id = m.id ' +
      `WHERE m.session_id = ${idSql} ` +
      'ORDER BY m.time_created ASC, p.time_created ASC, p.id ASC',
  );
}

async function readOpencodeTranscript(ctx, { cwd, sessionId }) {
  if (!cwd) return null;
  const spellings = kit.spellingsOf(cwd);
  if (!spellings.length) return null;
  const rows = await opencodeSessionParts(ctx, spellings, sessionId);
  if (!rows || !rows.length) return null;

  const out = [];
  let lastUserKey = null;
  for (const row of rows) {
    let message;
    let part;
    try {
      message = typeof row.message === 'string' ? JSON.parse(row.message) : row.message;
      part = typeof row.part === 'string' ? JSON.parse(row.part) : row.part;
    } catch (_) {
      continue;
    }
    if (!part || typeof part !== 'object') continue;

    if (part.type === 'tool') {
      const name = part.tool || part.name || 'tool';
      out.push(`[${name}]`);
      continue;
    }
    if (part.type !== 'text' || typeof part.text !== 'string') continue;
    const body = part.text.trim();
    if (!body) continue;

    const role = message && message.role === 'user' ? 'user' : 'assistant';
    if (role === 'user') {
      const key = `${message && message.id}|user`;
      if (key !== lastUserKey) {
        out.push(`\n› ${body}\n`);
        lastUserKey = key;
      } else {
        out.push(body);
      }
    } else {
      out.push(body);
    }
  }
  return out.length ? out.join('\n') : null;
}

async function extractOpencodeFileLinks(ctx, { cwd, projectPath, sessionId }) {
  const spellings = sessionsKit.dirSpellings(cwd, projectPath);
  if (!spellings.length) return [];

  const sessionIds = [];
  if (sessionId) {
    sessionIds.push(sessionId);
  } else {
    const dirs = spellings.map(kit.sqlString).join(', ');
    const rows = await queryOpencode(
      ctx,
      'SELECT id FROM session ' +
        `WHERE directory IN (${dirs}) ` +
        'AND parent_id IS NULL AND time_archived IS NULL ' +
        'ORDER BY time_updated DESC LIMIT 2',
    );
    for (const row of rows || []) {
      const id = String(row.id || '');
      if (kit.SAFE_SESSION_ID.test(id) && !sessionIds.includes(id)) sessionIds.push(id);
    }
  }

  const maps = [];
  for (const id of sessionIds) {
    const rows = await opencodeSessionParts(ctx, spellings, id);
    if (!rows || !rows.length) continue;
    const map = new Map();
    for (const row of rows) {
      let message;
      let part;
      try {
        message = typeof row.message === 'string' ? JSON.parse(row.message) : row.message;
        part = typeof row.part === 'string' ? JSON.parse(row.part) : row.part;
      } catch (_) {
        continue;
      }
      if (!part || part.type !== 'text' || typeof part.text !== 'string') continue;
      if (message && message.role === 'user') continue;
      sessionsKit.extractMarkdownFileLinks(part.text, map);
    }
    maps.push(map);
  }
  return sessionsKit.mergeLinkMaps(maps);
}

module.exports = {
  id: 'opencode',
  label: 'opencode',
  bin: 'opencode',
  hint: 'agent.hint.opencode',
  binDirs: ['.opencode/bin'],
  homeDir: configDir,
  dataDir,
  launch: {
    baseArgs: ['--auto'],
    resumeArgs: ['--session', '{id}'],
    continueArgs: ['--continue'],
  },
  instructions: {
    project: 'AGENTS.md',
    global: (ctx) => path.join(configDir(ctx), 'AGENTS.md'),
  },
  syncProtected: ['AGENTS.md', '.opencode', '.agents', 'opencode.json', 'opencode.jsonc'],
  tui: {
    nativeSelection: false,
    dedupeRedraws: false,
  },
  sessions: {
    list: listOpencodeSessions,
    readTranscript: readOpencodeTranscript,
    extractFileLinks: extractOpencodeFileLinks,
  },
  localUsage: {
    collect: collectOpencodeLocalUsage,
  },
  options: [
    {
      id: 'model',
      labelKey: 'bar.model',
      order: 10,
      onDefault: 'omit',
      choices: discoverModels,
      readDefault(ctx) {
        const data = kit.readJson(configFile(ctx));
        const name = data && data.model;
        return typeof name === 'string' && kit.SAFE_ID.test(name) ? name : 'default';
      },
      configFiles: (ctx) => [configFile(ctx)],
      validate: (value) => typeof value === 'string' && kit.SAFE_ID.test(value),
      apply: (value) => ({ args: ['--model', value] }),
    },
  ],
};
