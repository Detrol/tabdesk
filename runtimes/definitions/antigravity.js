const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { pathToFileURL } = require('url');
const kit = require('../kit');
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

function antigravityContentText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((b) => b && typeof b === 'object' && typeof b.text === 'string')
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
  syncProtected: ['AGENTS.md', '.gemini', '.agent', '.agents'],
  tui: {
    nativeSelection: true,
    dedupeRedraws: true,
  },
  sessions: {
    list: listAntigravitySessions,
    readTranscript: readAntigravityTranscript,
    extractFileLinks: extractAntigravityFileLinks,
  },
  options: [
    {
      id: 'model',
      labelKey: 'bar.model',
      order: 10,
      onDefault: 'omit',
      choices: discoverModels,
      readDefault(ctx) {
        const data = kit.readJson(settingsFile(ctx));
        const raw = data && typeof data.model === 'string' ? data.model.trim() : '';
        return raw || 'default';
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
        const lvl = data && (data.effort || data.reasoningEffort);
        return typeof lvl === 'string' && EFFORT_LEVELS.includes(lvl) ? lvl : 'default';
      },
      configFiles: (ctx) => [settingsFile(ctx)],
      validate: (value) => EFFORT_LEVELS.includes(value),
      apply: (value) => ({ args: ['--effort', value] }),
    },
  ],
};
