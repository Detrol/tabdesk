const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const kit = require('../kit');
const sessionsKit = require('../sessions-kit');

const CLAUDE_MAX_FILES = 40;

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
  const dirs = [...new Set(spellings.map(sessionsKit.slugForPath))].map((n) => path.join(base, n));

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
    const file = path.join(base, sessionsKit.slugForPath(spelling), `${sessionId}.jsonl`);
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
    if (rec.type === 'user' && /^<(local-command|command-name|system-reminder)/.test(body))
      continue;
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
  syncProtected: ['CLAUDE.md', '.claude'],
  tui: {
    nativeSelection: true,
    dedupeRedraws: false,
    askingScreenPatterns: [/\bReady to code\?/],
  },
  sessions: {
    list: listClaudeSessions,
    readTranscript: readClaudeTranscript,
    extractFileLinks: extractClaudeFileLinks,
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
};
