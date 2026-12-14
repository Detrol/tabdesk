const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const kit = require('../kit');
const sessionsKit = require('../sessions-kit');

const AUTONOMY_LEVELS = ['low', 'medium', 'high'];
const AUTONOMY_FALLBACK = 'medium';
const AUTONOMY_CHOICES = [kit.DEFAULT_CHOICE, ...AUTONOMY_LEVELS.map((id) => kit.optionChoice(id))];

function homeDir(ctx) {
  return path.join(path.resolve(ctx.homeDir), '.factory');
}

function settingsFile(ctx) {
  return path.join(homeDir(ctx), 'settings.json');
}

function droidIndexEntries(ctx) {
  const parsed = kit.readJson(path.join(homeDir(ctx), 'sessions-index.json'));
  return parsed && Array.isArray(parsed.entries) ? parsed.entries : [];
}

async function droidIsSubagent(file) {
  const head = await kit.readHead(file, sessionsKit.MARK_BYTES);
  const nl = head.indexOf('\n');
  const firstLine = nl >= 0 ? head.slice(0, nl) : head;
  try {
    const start = JSON.parse(firstLine);
    return start != null && start.callingSessionId != null;
  } catch (_) {
    return false;
  }
}

async function listDroidSessions(ctx, cwd) {
  const base = homeDir(ctx);
  const spellings = new Set(kit.spellingsOf(cwd));
  const candidates = droidIndexEntries(ctx)
    .filter((e) => e && spellings.has(e.cwd) && kit.SAFE_SESSION_ID.test(String(e.sessionId || '')))
    .sort((a, b) => (Number(b.mtime) || 0) - (Number(a.mtime) || 0));

  const out = [];
  for (const entry of candidates) {
    if (out.length >= sessionsKit.MAX_PER_RUNTIME) break;
    const id = String(entry.sessionId);
    const file = path.join(base, 'sessions', sessionsKit.slugForPath(entry.cwd), `${id}.jsonl`);
    if (await droidIsSubagent(file)) continue;
    const st = await fsp.stat(file).catch(() => null);
    out.push({
      id,
      title: sessionsKit.clipTitle(entry.title || ''),
      at: Number(entry.mtime) || (st ? st.mtimeMs : 0),
      born: st ? st.birthtimeMs : Number(entry.mtime) || 0,
    });
  }
  return out;
}

function findDroidSessionFile(ctx, spellings, sessionId) {
  const base = path.join(homeDir(ctx), 'sessions');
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

function readDroidTranscript(ctx, { cwd, sessionId }) {
  if (!cwd) return null;
  const file = findDroidSessionFile(ctx, kit.spellingsOf(cwd), sessionId);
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
    if (!rec || rec.type !== 'message' || !rec.message) continue;
    const body = sessionsKit.contentBlocksToText(rec.message.content).trim();
    if (!body) continue;
    out.push(rec.message.role === 'user' ? `\n› ${body}\n` : body);
  }
  return out.length ? out.join('\n') : null;
}

function extractDroidLinksFromFile(file) {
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
    if (!rec || rec.type !== 'message' || !rec.message || rec.message.role !== 'assistant') {
      continue;
    }
    const content = rec.message.content;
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

async function extractDroidFileLinks(ctx, { cwd, projectPath, sessionId }) {
  const spellings = sessionsKit.dirSpellings(cwd, projectPath);
  if (!spellings.length) return [];

  const files = [];
  if (sessionId) {
    const file = findDroidSessionFile(ctx, spellings, sessionId);
    if (file) files.push(file);
  } else {
    const dirsToList = [...new Set([cwd, projectPath].filter(Boolean))];
    const listed = (await Promise.all(dirsToList.map((d) => listDroidSessions(ctx, d))))
      .flat()
      .sort((a, b) => b.at - a.at);
    const seen = new Set();
    for (const row of listed) {
      if (files.length >= 2) break;
      if (seen.has(row.id)) continue;
      seen.add(row.id);
      const file = findDroidSessionFile(ctx, spellings, row.id);
      if (file && !files.includes(file)) files.push(file);
    }
  }

  return sessionsKit.mergeLinkMaps(files.map(extractDroidLinksFromFile));
}

module.exports = {
  id: 'droid',
  label: 'Droid',
  bin: 'droid',
  hint: 'agent.hint.droid',
  homeDir,
  launch: {
    baseArgs: [],
    resumeArgs: ['-r', '{id}'],
    continueArgs: ['-r'],
  },
  instructions: {
    project: 'AGENTS.md',
    global: (ctx) => path.join(homeDir(ctx), 'AGENTS.md'),
  },
  syncProtected: ['AGENTS.md', '.factory', '.agent', '.agents'],
  tui: {
    nativeSelection: true,
    dedupeRedraws: false,
  },
  sessions: {
    list: listDroidSessions,
    readTranscript: readDroidTranscript,
    extractFileLinks: extractDroidFileLinks,
  },
  options: [
    {
      id: 'autonomy',
      labelKey: 'bar.autonomy',
      order: 30,
      onDefault: 'inject',
      fallback: AUTONOMY_FALLBACK,
      choices: () => AUTONOMY_CHOICES,
      readDefault(ctx) {
        const data = kit.readJson(settingsFile(ctx));
        const lvl =
          data && data.sessionDefaultSettings && data.sessionDefaultSettings.autonomyLevel;
        return typeof lvl === 'string' && AUTONOMY_LEVELS.includes(lvl) ? lvl : AUTONOMY_FALLBACK;
      },
      configFiles: (ctx) => [settingsFile(ctx)],
      validate: (value) => AUTONOMY_LEVELS.includes(value),
      apply: (value) => ({ args: ['--auto', value] }),
    },
  ],
};
