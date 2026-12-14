const fs = require('fs');
const os = require('os');
const path = require('path');
const defaultHistory = require('./history');
const defaultOpencodeStore = require('./opencode-store');

const MAX_CANDIDATES = 64;
const MAX_LABELS = 32;
const MAX_PATH_LENGTH = 4096;
const TRANSCRIPT_TAIL_BYTES = 512 * 1024;
const TRANSCRIPT_CACHE_MAX = 16;
const TRANSCRIPT_FILES_TTL_MS = 2000;
const CODEX_SCAN_MAX_DAYS = 3;
const CODEX_SCAN_MAX_FILES = 20;
const CODEX_META_BYTES = 16 * 1024;
const SAFE_SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const SKIP_LINK_SCHEME_RE = /^(?:https?|mailto|javascript|data|tel|about):/i;
const FILE_OR_EDITOR_URI_RE = /^(?:file|vscode|vscode-insiders|cursor|windsurf|zed):\/\//i;
const EDITOR_FILE_URI_RE =
  /^(vscode|vscode-insiders|cursor|windsurf|zed):\/\/file(\/[^?#]*)(?:\?[^#]*)?(#.*)?$/i;

const BLOCKED_EXTERNAL_EXTENSIONS = new Set([
  '.desktop',
  '.sh',
  '.bash',
  '.zsh',
  '.fish',
  '.ksh',
  '.csh',
  '.appimage',
  '.run',
  '.bin',
  '.elf',
  '.exe',
  '.bat',
  '.cmd',
  '.com',
  '.msi',
  '.ps1',
  '.vbs',
  '.jar',
  '.command',
  '.action',
  '.workflow',
  '.deb',
  '.rpm',
  '.flatpakref',
]);

function positiveInt(value) {
  const num = Number(value);
  return Number.isInteger(num) && num >= 1 ? num : null;
}

function parseHashLocation(hash) {
  if (!hash) return { line: null, column: null, endLine: null };
  const body = hash.startsWith('#') ? hash.slice(1) : hash;
  const match = /^L?(\d+)(?:C(\d+))?(?:-L?(\d+)(?:C\d+)?)?$/i.exec(body);
  if (!match) return { line: null, column: null, endLine: null };
  return {
    line: positiveInt(match[1]),
    column: positiveInt(match[2]),
    endLine: positiveInt(match[3]),
  };
}

function pathExists(io, candidate) {
  try {
    io.statSync(candidate);
    return true;
  } catch (_) {
    return false;
  }
}

function parseFileUrl(raw, io = fs, localHostname = os.hostname()) {
  if (
    typeof raw !== 'string' ||
    !FILE_OR_EDITOR_URI_RE.test(raw) ||
    raw.includes('\0') ||
    raw.length > MAX_PATH_LENGTH
  ) {
    return null;
  }

  let rawPathname;
  let hash = '';
  const editorMatch = EDITOR_FILE_URI_RE.exec(raw);
  if (editorMatch) {
    rawPathname = editorMatch[2].replace(/^\/+/, '/');
    hash = editorMatch[3] || '';
  } else if (/^file:\/\//i.test(raw)) {
    let parsed;
    try {
      parsed = new URL(raw);
    } catch (_) {
      return null;
    }
    if (parsed.username || parsed.password || parsed.port) return null;
    const host = (parsed.hostname || '').toLowerCase();
    const localHost = typeof localHostname === 'string' ? localHostname.toLowerCase() : '';
    if (host && host !== 'localhost' && (!localHost || host !== localHost)) return null;
    rawPathname = parsed.pathname;
    hash = parsed.hash || '';
  } else {
    return null;
  }

  let pathname;
  try {
    pathname = decodeURIComponent(rawPathname);
  } catch (_) {
    return null;
  }
  if (!pathname || pathname.includes('\0')) return null;

  let { line, column, endLine } = parseHashLocation(hash);
  if (!line && !pathExists(io, pathname)) {
    const rangeSuffix = /:(\d+)-(\d+)$/.exec(pathname);
    if (rangeSuffix) {
      pathname = pathname.slice(0, rangeSuffix.index);
      line = positiveInt(rangeSuffix[1]);
      endLine = positiveInt(rangeSuffix[2]);
    } else {
      const suffix = /:(\d+)(?::(\d+))?$/.exec(pathname);
      if (suffix) {
        pathname = pathname.slice(0, suffix.index);
        line = positiveInt(suffix[1]);
        column = positiveInt(suffix[2]);
      }
    }
  }
  return { path: pathname, line, column, endLine };
}

function expandHome(value, homeDir) {
  if (!homeDir) return value;
  if (value === '~') return homeDir;
  if (value.startsWith('~/')) return path.join(homeDir, value.slice(2));
  return value;
}

function resolveSinglePath(
  rawInput,
  cwd,
  { io = fs, homeDir = os.homedir(), localHostname = os.hostname() } = {},
) {
  if (typeof rawInput !== 'string') return { exists: false, resolvedPath: '' };
  const trimmed = rawInput.trim();
  if (!trimmed || trimmed.includes('\0') || trimmed.length > MAX_PATH_LENGTH) {
    return { exists: false, resolvedPath: '' };
  }

  let candidatePath = trimmed;
  let line = null;
  let column = null;
  let endLine = null;

  if (FILE_OR_EDITOR_URI_RE.test(trimmed)) {
    const parsed = parseFileUrl(trimmed, io, localHostname);
    if (!parsed) return { exists: false, resolvedPath: '' };
    candidatePath = parsed.path;
    line = parsed.line;
    column = parsed.column;
    endLine = parsed.endLine;
  } else {
    candidatePath = expandHome(candidatePath, homeDir);
  }

  let resolvedPath;
  if (path.isAbsolute(candidatePath)) {
    resolvedPath = path.resolve(candidatePath);
  } else if (typeof cwd === 'string' && cwd && path.isAbsolute(cwd) && !cwd.includes('\0')) {
    resolvedPath = path.resolve(cwd, candidatePath);
  } else {
    return { exists: false, resolvedPath: '' };
  }

  try {
    const stat = io.statSync(resolvedPath);
    const kind = stat.isDirectory() ? 'directory' : stat.isFile() ? 'file' : 'other';
    return { exists: kind !== 'other', resolvedPath, kind, line, column, endLine };
  } catch (_) {
    return { exists: false, resolvedPath, kind: null, line, column, endLine };
  }
}

function hasBlockedExtension(filePath) {
  const ext = path.extname(filePath || '').toLowerCase();
  return Boolean(ext && BLOCKED_EXTERNAL_EXTENSIONS.has(ext));
}

function classifyExternalTarget(resolvedPath, io = fs, platform = process.platform) {
  let real;
  let stat;
  try {
    real = io.realpathSync(resolvedPath);
    stat = io.statSync(real);
  } catch (error) {
    return { allowed: false, reason: error && error.code === 'ENOENT' ? 'missing' : 'open-failed' };
  }

  if (stat.isDirectory()) return { allowed: true, kind: 'directory', real };
  if (!stat.isFile()) return { allowed: false, reason: 'not-file' };
  if (hasBlockedExtension(resolvedPath) || hasBlockedExtension(real)) {
    return { allowed: false, reason: 'blocked-executable' };
  }
  if (platform !== 'win32' && (stat.mode & 0o111) !== 0) {
    return { allowed: false, reason: 'blocked-executable' };
  }
  return { allowed: true, kind: 'file', real };
}

function normalizeLabel(label) {
  return String(label || '')
    .replace(/\s+/g, ' ')
    .trim();
}

function stripInlineMarkdown(label) {
  return normalizeLabel(label)
    .replace(/^`+|`+$/g, '')
    .replace(/^\*+|\*+$/g, '')
    .replace(/^_+|_+$/g, '')
    .trim();
}

function splitMarkdownTargetLocation(rawTarget) {
  if (FILE_OR_EDITOR_URI_RE.test(rawTarget)) {
    return { path: rawTarget, uri: rawTarget, line: null, column: null, endLine: null };
  }
  const hashIdx = rawTarget.indexOf('#');
  if (hashIdx > 0) {
    const loc = parseHashLocation(rawTarget.slice(hashIdx));
    if (loc.line) return { path: rawTarget.slice(0, hashIdx), uri: null, ...loc };
  }
  const parenMatch = /\((\d+)(?:,\s*(\d+))?\)$/.exec(rawTarget);
  if (parenMatch && parenMatch.index > 0) {
    return {
      path: rawTarget.slice(0, parenMatch.index),
      uri: null,
      line: positiveInt(parenMatch[1]),
      column: positiveInt(parenMatch[2]),
      endLine: null,
    };
  }
  const rangeMatch = /:(\d+)-(\d+)$/.exec(rawTarget);
  if (rangeMatch && rangeMatch.index > 0) {
    return {
      path: rawTarget.slice(0, rangeMatch.index),
      uri: null,
      line: positiveInt(rangeMatch[1]),
      column: null,
      endLine: positiveInt(rangeMatch[2]),
    };
  }
  const colonMatch = /:(\d+)(?::(\d+))?$/.exec(rawTarget);
  if (colonMatch && colonMatch.index > 0) {
    return {
      path: rawTarget.slice(0, colonMatch.index),
      uri: null,
      line: positiveInt(colonMatch[1]),
      column: positiveInt(colonMatch[2]),
      endLine: null,
    };
  }
  return { path: rawTarget, uri: null, line: null, column: null, endLine: null };
}

function parseMarkdownTargetAt(text, startIdx) {
  if (text[startIdx] === '<') {
    const closeAngle = text.indexOf('>', startIdx + 1);
    if (closeAngle < 0) return null;
    let end = closeAngle + 1;
    while (end < text.length && text[end] === ' ') end += 1;
    if (text[end] !== ')') return null;
    return { target: text.slice(startIdx + 1, closeAngle).trim(), endIdx: end };
  }
  let depth = 0;
  let i = startIdx;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '\n' || ch === '\r') return null;
    if (ch === '(') depth += 1;
    else if (ch === ')') {
      if (depth === 0) return { target: text.slice(startIdx, i).trim(), endIdx: i };
      depth -= 1;
    }
    i += 1;
  }
  return null;
}

function extractMarkdownFileLinks(markdownText, targetMap = new Map()) {
  if (typeof markdownText !== 'string' || !markdownText.includes('](')) return targetMap;
  let pos = 0;
  while (pos < markdownText.length) {
    const open = markdownText.indexOf('[', pos);
    if (open < 0) break;
    if (open > 0 && markdownText[open - 1] === '!') {
      pos = open + 1;
      continue;
    }
    const close = markdownText.indexOf('](', open + 1);
    if (close < 0) break;
    const rawLabel = markdownText.slice(open + 1, close);
    if (!rawLabel || rawLabel.includes('\n') || rawLabel.includes('[')) {
      pos = open + 1;
      continue;
    }
    const parsedTarget = parseMarkdownTargetAt(markdownText, close + 2);
    if (!parsedTarget) {
      pos = close + 2;
      continue;
    }
    pos = parsedTarget.endIdx + 1;
    const rawTarget = parsedTarget.target;
    if (!rawTarget || rawTarget.startsWith('#') || SKIP_LINK_SCHEME_RE.test(rawTarget)) continue;

    const entry = splitMarkdownTargetLocation(rawTarget);
    if (!entry.path || entry.path.includes('\0')) continue;

    const label = normalizeLabel(rawLabel);
    if (label) targetMap.set(label, entry);
    const stripped = stripInlineMarkdown(rawLabel);
    if (stripped && stripped !== label) targetMap.set(stripped, entry);
  }
  return targetMap;
}

function readTailUtf8(filePath, maxBytes, io) {
  let fd;
  try {
    const stat = io.statSync(filePath);
    if (!stat.isFile() || !stat.size) return { raw: '', mtimeMs: stat.mtimeMs, size: stat.size };
    const start = Math.max(0, stat.size - maxBytes);
    const len = stat.size - start;
    const buf = Buffer.allocUnsafe(len);
    fd = io.openSync(filePath, 'r');
    const bytesRead = io.readSync(fd, buf, 0, len, start);
    let raw = buf.subarray(0, bytesRead).toString('utf8');
    if (start > 0) {
      const nl = raw.indexOf('\n');
      raw = nl >= 0 ? raw.slice(nl + 1) : '';
    }
    return { raw, mtimeMs: stat.mtimeMs, size: stat.size };
  } catch (_) {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        io.closeSync(fd);
      } catch (_) {
        /* best effort */
      }
    }
  }
}

function readHeadUtf8(filePath, maxBytes, io) {
  let fd;
  try {
    const stat = io.statSync(filePath);
    if (!stat.isFile() || !stat.size) return '';
    const len = Math.min(stat.size, maxBytes);
    const buf = Buffer.allocUnsafe(len);
    fd = io.openSync(filePath, 'r');
    const bytesRead = io.readSync(fd, buf, 0, len, 0);
    return buf.subarray(0, bytesRead).toString('utf8');
  } catch (_) {
    return '';
  } finally {
    if (fd !== undefined) {
      try {
        io.closeSync(fd);
      } catch (_) {
        /* best effort */
      }
    }
  }
}

function extractCodexLineTexts(rec, out) {
  const payload = rec && rec.payload;
  if (!payload) return;
  if (rec.type === 'event_msg') {
    if (
      payload.type === 'item_completed' &&
      payload.item &&
      payload.item.type === 'AgentMessage' &&
      Array.isArray(payload.item.content)
    ) {
      for (const block of payload.item.content) {
        if (block && typeof block.text === 'string') out.push(block.text);
      }
    } else if (payload.type === 'task_complete' && typeof payload.last_agent_message === 'string') {
      out.push(payload.last_agent_message);
    }
    return;
  }
  if (
    rec.type === 'response_item' &&
    payload.type === 'message' &&
    payload.role === 'assistant' &&
    Array.isArray(payload.content)
  ) {
    for (const block of payload.content) {
      if (block && typeof block.text === 'string') out.push(block.text);
    }
  }
}

function extractClaudeLineTexts(rec, out) {
  if (!rec || rec.type !== 'assistant') return;
  const content = rec.message && rec.message.content;
  if (typeof content === 'string') {
    out.push(content);
    return;
  }
  if (!Array.isArray(content)) return;
  for (const block of content) {
    if (block && block.type === 'text' && typeof block.text === 'string') out.push(block.text);
  }
}

function extractLinksFromJsonl(raw, agent) {
  const links = new Map();
  if (!raw) return links;
  for (const line of raw.split('\n')) {
    if (!line || line[0] !== '{' || !line.includes('](')) continue;
    let rec;
    try {
      rec = JSON.parse(line);
    } catch (_) {
      continue;
    }
    const texts = [];
    if (agent === 'codex') extractCodexLineTexts(rec, texts);
    else if (agent === 'claude') extractClaudeLineTexts(rec, texts);
    for (const text of texts) extractMarkdownFileLinks(text, links);
  }
  return links;
}

function isFileInsideDir(rootDir, candidatePath, io) {
  if (!rootDir || !candidatePath) return false;
  try {
    const rootReal = io.realpathSync(rootDir);
    const fileReal = io.realpathSync(candidatePath);
    const stat = io.statSync(fileReal);
    if (!stat.isFile()) return false;
    const rel = path.relative(rootReal, fileReal);
    return Boolean(
      rel && !rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel),
    );
  } catch (_) {
    return false;
  }
}

function listRecentCodexDayDirs(sessionsDir, io) {
  const out = [];
  const readSubdirs = (dir) => {
    try {
      return io
        .readdirSync(dir, { withFileTypes: true })
        .filter((e) => e.isDirectory())
        .map((e) => e.name)
        .sort()
        .reverse();
    } catch (_) {
      return [];
    }
  };
  for (const year of readSubdirs(sessionsDir)) {
    for (const month of readSubdirs(path.join(sessionsDir, year))) {
      for (const day of readSubdirs(path.join(sessionsDir, year, month))) {
        out.push(path.join(sessionsDir, year, month, day));
        if (out.length >= CODEX_SCAN_MAX_DAYS) return out;
      }
    }
  }
  return out;
}

function createTerminalLinks(options = {}) {
  const io = options.fs || fs;
  const home = options.os || os;
  const shell = options.shell;
  const projectFiles = options.projectFiles || null;
  const platform = options.platform || process.platform;
  const historyMod = options.history || defaultHistory;
  const store = options.opencodeStore || defaultOpencodeStore;
  const runtimes = options.runtimes || null;
  const transcriptLinkCache = new Map();
  const transcriptFilesCache = new Map();

  function homeDirOf() {
    return typeof home.homedir === 'function' ? home.homedir() : '';
  }

  function codexDbPath() {
    return options.codexDb || path.join(homeDirOf(), '.codex', 'state_5.sqlite');
  }

  function codexSessionsDirPath() {
    return options.codexSessionsDir || path.join(homeDirOf(), '.codex', 'sessions');
  }

  function claudeProjectsDirPath() {
    return options.claudeProjectsDir || path.join(homeDirOf(), '.claude', 'projects');
  }

  function dirSpellings(cwd, projectPath) {
    const out = new Set();
    for (const dir of [cwd, projectPath]) {
      if (typeof dir !== 'string' || !dir) continue;
      if (typeof historyMod.spellingsOf === 'function') {
        for (const s of historyMod.spellingsOf(dir)) out.add(s);
      } else {
        out.add(dir);
      }
    }
    return [...out];
  }

  async function findCodexTranscriptFiles(cwd, projectPath, agentSession) {
    const sessionsDir = codexSessionsDirPath();
    const found = [];
    const addIfValid = (candidate) => {
      if (!candidate || found.includes(candidate)) return;
      if (isFileInsideDir(sessionsDir, candidate, io)) found.push(candidate);
    };

    const db = codexDbPath();
    let queriedDb = false;
    if (db && store && typeof store.query === 'function') {
      try {
        if (io.existsSync(db)) {
          queriedDb = true;
          if (typeof agentSession === 'string' && SAFE_SESSION_ID.test(agentSession)) {
            const rows = await store.query(
              `SELECT rollout_path FROM threads WHERE id = ${store.sqlString(agentSession)} LIMIT 1`,
              db,
            );
            for (const row of rows || []) addIfValid(row && row.rollout_path);
          }
          const spellings = dirSpellings(cwd, projectPath);
          if (spellings.length) {
            const dirs = spellings.map(store.sqlString).join(', ');
            const rows = await store.query(
              'SELECT rollout_path FROM threads ' +
                `WHERE cwd IN (${dirs}) AND archived = 0 ` +
                "AND source NOT IN ('exec', 'codex_exec', 'mcp') " +
                'ORDER BY COALESCE(NULLIF(recency_at_ms, 0), NULLIF(updated_at_ms, 0), updated_at * 1000) DESC ' +
                'LIMIT 2',
              db,
            );
            for (const row of rows || []) addIfValid(row && row.rollout_path);
          }
        }
      } catch (_) {
        queriedDb = false;
      }
    }

    if (found.length || queriedDb) return found;

    // Fallback when state_5.sqlite is unavailable: scan most recent day directories.
    const spellings = new Set(dirSpellings(cwd, projectPath));
    let opened = 0;
    for (const dayDir of listRecentCodexDayDirs(sessionsDir, io)) {
      if (found.length >= 2 || opened >= CODEX_SCAN_MAX_FILES) break;
      let names;
      try {
        names = io
          .readdirSync(dayDir)
          .filter((n) => n.endsWith('.jsonl'))
          .sort()
          .reverse();
      } catch (_) {
        continue;
      }
      for (const name of names) {
        if (found.length >= 2 || opened >= CODEX_SCAN_MAX_FILES) break;
        const file = path.join(dayDir, name);
        if (
          typeof agentSession === 'string' &&
          SAFE_SESSION_ID.test(agentSession) &&
          name.includes(agentSession)
        ) {
          addIfValid(file);
          continue;
        }
        opened += 1;
        const head = readHeadUtf8(file, CODEX_META_BYTES, io);
        const nl = head.indexOf('\n');
        const meta =
          typeof historyMod.codexMeta === 'function'
            ? historyMod.codexMeta(nl > 0 ? head.slice(0, nl) : head)
            : null;
        if (meta && !meta.skip && spellings.has(meta.cwd)) addIfValid(file);
      }
    }
    return found;
  }

  function findClaudeTranscriptFiles(cwd, projectPath, agentSession) {
    const baseDir = claudeProjectsDirPath();
    if (!baseDir || typeof historyMod.claudeDirFor !== 'function') return [];
    const found = [];
    const addIfValid = (candidate) => {
      if (!candidate || found.includes(candidate)) return;
      if (isFileInsideDir(baseDir, candidate, io)) found.push(candidate);
    };

    const projectDirs = dirSpellings(cwd, projectPath).map((dir) =>
      path.join(baseDir, historyMod.claudeDirFor(dir)),
    );
    if (typeof agentSession === 'string' && SAFE_SESSION_ID.test(agentSession)) {
      for (const dir of projectDirs) addIfValid(path.join(dir, `${agentSession}.jsonl`));
    }

    const recent = [];
    for (const dir of projectDirs) {
      let names;
      try {
        names = io.readdirSync(dir).filter((n) => n.endsWith('.jsonl'));
      } catch (_) {
        continue;
      }
      for (const name of names) {
        const file = path.join(dir, name);
        try {
          const stat = io.statSync(file);
          if (stat.isFile()) recent.push({ file, mtimeMs: stat.mtimeMs });
        } catch (_) {
          /* skip */
        }
      }
    }
    recent.sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const entry of recent.slice(0, 2)) addIfValid(entry.file);
    return found;
  }

  async function getTranscriptFiles(agent, cwd, projectPath, agentSession) {
    if (agent !== 'codex' && agent !== 'claude') return [];
    const key = `${agent}\0${cwd || ''}\0${projectPath || ''}\0${agentSession || ''}`;
    const cached = transcriptFilesCache.get(key);
    if (cached && Date.now() <= cached.expiresAt) return cached.files;

    const files =
      agent === 'codex'
        ? await findCodexTranscriptFiles(cwd, projectPath, agentSession)
        : findClaudeTranscriptFiles(cwd, projectPath, agentSession);

    if (transcriptFilesCache.size >= 32) {
      const oldest = transcriptFilesCache.keys().next().value;
      if (oldest !== undefined) transcriptFilesCache.delete(oldest);
    }
    transcriptFilesCache.set(key, { files, expiresAt: Date.now() + TRANSCRIPT_FILES_TTL_MS });
    return files;
  }

  function getLinksForTranscriptFile(filePath, agent) {
    let stat;
    try {
      stat = io.statSync(filePath);
    } catch (_) {
      return null;
    }
    const cacheKey = `${filePath}\0${stat.mtimeMs}\0${stat.size}`;
    const hit = transcriptLinkCache.get(cacheKey);
    if (hit) return hit;

    const tail = readTailUtf8(filePath, TRANSCRIPT_TAIL_BYTES, io);
    const map = tail ? extractLinksFromJsonl(tail.raw, agent) : new Map();
    if (transcriptLinkCache.size >= TRANSCRIPT_CACHE_MAX) {
      const oldest = transcriptLinkCache.keys().next().value;
      if (oldest !== undefined) transcriptLinkCache.delete(oldest);
    }
    transcriptLinkCache.set(cacheKey, map);
    return map;
  }

  async function getRuntimeLinkMap(runtimeId, cwd, projectPath, agentSession) {
    if (!runtimes || typeof runtimes.extractTranscriptLinks !== 'function' || !runtimeId) {
      return null;
    }
    const links = await runtimes.extractTranscriptLinks({
      runtimeId,
      cwd,
      projectPath,
      sessionId: agentSession || null,
    });
    const map = new Map();
    if (!Array.isArray(links)) return map;
    for (const item of links) {
      if (!item || typeof item !== 'object') continue;
      const key = normalizeLabel(item.label);
      if (!key || map.has(key)) continue;
      map.set(key, {
        path: item.path || item.target || '',
        uri: item.uri || null,
        line: item.line || null,
        column: item.column || null,
        endLine: item.endLine || null,
      });
    }
    return map;
  }

  async function resolvePaths({
    cwd,
    projectPath,
    agent,
    runtimeId,
    agentSession,
    candidates,
    labels,
  } = {}) {
    const homeDir = homeDirOf();
    const localHostname = typeof home.hostname === 'function' ? home.hostname() : os.hostname();
    const resolvedRuntimeId = runtimeId !== undefined ? runtimeId : agent;

    const results =
      Array.isArray(candidates) && candidates.length
        ? candidates.slice(0, MAX_CANDIDATES).map((entry) => {
            const raw =
              typeof entry === 'string' ? entry : entry && (entry.uri || entry.path || entry.raw);
            const res = resolveSinglePath(raw, cwd, { io, homeDir, localHostname });
            return {
              exists: res.exists,
              resolvedPath: res.resolvedPath,
              kind: res.kind || null,
              line: res.line || null,
              column: res.column || null,
              endLine: res.endLine || null,
            };
          })
        : [];

    let labelResults = [];
    if (Array.isArray(labels) && labels.length) {
      const slice = labels.slice(0, MAX_LABELS);
      let maps = [];
      if (runtimes && typeof runtimes.extractTranscriptLinks === 'function') {
        const runtimeMap = await getRuntimeLinkMap(
          resolvedRuntimeId,
          cwd,
          projectPath,
          agentSession,
        );
        if (runtimeMap && runtimeMap.size > 0) maps = [runtimeMap];
      } else {
        const files = await getTranscriptFiles(resolvedRuntimeId, cwd, projectPath, agentSession);
        maps = files
          .map((file) => getLinksForTranscriptFile(file, resolvedRuntimeId))
          .filter(Boolean);
      }

      labelResults = slice.map((entry) => {
        const text = normalizeLabel(typeof entry === 'string' ? entry : entry && entry.text);
        if (!text || !maps.length) return { exists: false, resolvedPath: '', kind: null };
        let matched = null;
        for (const map of maps) {
          if (map.has(text)) {
            matched = map.get(text);
            break;
          }
        }
        if (!matched) return { exists: false, resolvedPath: '', kind: null };

        let res = resolveSinglePath(matched.uri || matched.path, cwd, {
          io,
          homeDir,
          localHostname,
        });
        if (!res.exists && projectPath && projectPath !== cwd) {
          res = resolveSinglePath(matched.uri || matched.path, projectPath, {
            io,
            homeDir,
            localHostname,
          });
        }
        return {
          exists: res.exists,
          resolvedPath: res.resolvedPath,
          kind: res.kind || null,
          line: matched.line || res.line || null,
          column: matched.column || res.column || null,
          endLine: matched.endLine || res.endLine || null,
        };
      });
    }

    return { results, labelResults };
  }

  async function openTarget(args = {}) {
    const { target, uri, cwd, projectPath } = args;
    const homeDir = typeof home.homedir === 'function' ? home.homedir() : '';
    const localHostname = typeof home.hostname === 'function' ? home.hostname() : os.hostname();
    const resolved = resolveSinglePath(uri || target, cwd, { io, homeDir, localHostname });
    const line = positiveInt(args.line) || resolved.line;
    const column = positiveInt(args.column) || resolved.column;
    const endLine = positiveInt(args.endLine) || resolved.endLine;

    if (!resolved.exists) {
      return {
        ok: false,
        reason: 'missing',
        resolvedPath: resolved.resolvedPath || String(target || uri || ''),
      };
    }

    if (projectPath && projectFiles && typeof projectFiles.locatePath === 'function') {
      const located = await projectFiles.locatePath(projectPath, resolved.resolvedPath);
      if (
        located &&
        located.ok &&
        (located.kind === 'directory' || (located.kind === 'file' && located.openableInEditor))
      ) {
        return {
          ok: true,
          mode: 'project-files',
          kind: located.kind,
          projectPath,
          projectId: located.projectId,
          rootId: located.rootId,
          relativePath: located.relativePath,
          resolvedPath: resolved.resolvedPath,
          line,
          column,
          endLine,
        };
      }
    }

    const classification = classifyExternalTarget(resolved.resolvedPath, io, platform);
    if (!classification.allowed) {
      return { ok: false, reason: classification.reason, resolvedPath: resolved.resolvedPath };
    }

    if (!shell || typeof shell.openPath !== 'function') {
      return { ok: false, reason: 'open-failed', resolvedPath: resolved.resolvedPath };
    }
    const err = await shell.openPath(classification.real);
    if (err) {
      return { ok: false, reason: 'open-failed', error: err, resolvedPath: resolved.resolvedPath };
    }
    return {
      ok: true,
      mode: 'external',
      kind: classification.kind,
      resolvedPath: resolved.resolvedPath,
    };
  }

  return {
    resolvePaths,
    openTarget,
  };
}

module.exports = {
  BLOCKED_EXTERNAL_EXTENSIONS,
  classifyExternalTarget,
  createTerminalLinks,
  extractMarkdownFileLinks,
  parseFileUrl,
  resolveSinglePath,
};
