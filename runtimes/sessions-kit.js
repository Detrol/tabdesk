const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const kit = require('./kit');

const MAX_PER_RUNTIME = 10;
const MAX_TRANSCRIPT_BYTES = 8 * 1024 * 1024;
const TRANSCRIPT_LINK_TAIL_BYTES = 512 * 1024;
const META_BYTES = 16 * 1024;
const MARK_BYTES = 64 * 1024;
const HEAD_BYTES = 256 * 1024;
const TAIL_BYTES = 64 * 1024;
const FRESH_BIRTH_SLACK_MS = 5_000;
const RESTORED_TITLE_WINDOW_MS = 120_000;

const SKIP_LINK_SCHEME_RE = /^(?:https?|mailto|javascript|data|tel|about):/i;
const FILE_OR_EDITOR_URI_RE = /^(?:file|vscode|vscode-insiders|cursor|windsurf|zed):\/\//i;

function slugForPath(cwd) {
  return String(cwd).replace(/[^A-Za-z0-9]/g, '-');
}

function dirSpellings(cwd, projectPath) {
  const out = new Set();
  for (const dir of [cwd, projectPath]) {
    if (typeof dir !== 'string' || !dir) continue;
    for (const spelling of kit.spellingsOf(dir)) out.add(spelling);
  }
  return [...out];
}

function unquoteJsonString(raw) {
  try {
    return JSON.parse(`"${raw}"`);
  } catch (_) {
    return raw;
  }
}

function lastRegexMatch(text, re) {
  let m = null;
  let last = null;
  while ((m = re.exec(text)) !== null) last = m[1];
  return last === null ? null : unquoteJsonString(last);
}

function clipTitle(value, max = 90) {
  const one = String(value || '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!one) return null;
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
}

async function numericSubdirs(dir) {
  try {
    const entries = await fsp.readdir(dir, { withFileTypes: true });
    return entries.filter((e) => e.isDirectory() && /^\d+$/.test(e.name)).map((e) => e.name);
  } catch (_) {
    return [];
  }
}

function isFileInsideDir(rootDir, candidatePath) {
  if (!rootDir || !candidatePath) return false;
  try {
    const rootReal = fs.realpathSync(rootDir);
    const fileReal = fs.realpathSync(candidatePath);
    const stat = fs.statSync(fileReal);
    if (!stat.isFile()) return false;
    const rel = path.relative(rootReal, fileReal);
    return Boolean(
      rel && !rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel),
    );
  } catch (_) {
    return false;
  }
}

function readTailRaw(filePath, maxBytes = MAX_TRANSCRIPT_BYTES) {
  let fd;
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return null;
    if (!stat.size) return '';
    const start = Math.max(0, stat.size - maxBytes);
    const len = stat.size - start;
    const buf = Buffer.allocUnsafe(len);
    fd = fs.openSync(filePath, 'r');
    const bytesRead = fs.readSync(fd, buf, 0, len, start);
    let raw = buf.subarray(0, bytesRead).toString('utf8');
    if (start > 0) {
      const nl = raw.indexOf('\n');
      raw = nl >= 0 ? raw.slice(nl + 1) : '';
    }
    return raw;
  } catch (_) {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch (_) {
        /* best effort */
      }
    }
  }
}

function contentBlocksToText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text);
    } else if (block.type === 'tool_use') {
      parts.push(`[${block.name || 'tool'}]`);
    }
  }
  return parts.join('\n');
}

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

function mergeLinkMaps(maps) {
  const seen = new Set();
  const out = [];
  for (const map of maps) {
    if (!(map instanceof Map)) continue;
    for (const [label, entry] of map.entries()) {
      if (seen.has(label)) continue;
      seen.add(label);
      out.push({
        label,
        path: entry.path,
        uri: entry.uri || null,
        line: entry.line || null,
        column: entry.column || null,
        endLine: entry.endLine || null,
      });
    }
  }
  return out;
}

function titleMatchStart(tab) {
  return tab.tmuxCreatedAt === undefined ? tab.bornAt : tab.tmuxCreatedAt;
}

function inRestoredTitleWindow(tab, born) {
  return (
    tab.tmuxCreatedAt > 0 &&
    born >= tab.tmuxCreatedAt &&
    born - tab.tmuxCreatedAt <= RESTORED_TITLE_WINDOW_MS
  );
}

function recoverRestoredRow(tab, candidates, group) {
  const [match, another] = candidates.filter((r) => inRestoredTitleWindow(tab, r.born));
  if (!match || another) return null;
  const contested = group.some(
    (other) => other !== tab && !other.agentSession && inRestoredTitleWindow(other, match.born),
  );
  return contested ? null : match;
}

function reconcileRuntimeSessions({ runtimeId, rows = [], sessions = [], claimedIds = [] } = {}) {
  const list = Array.isArray(sessions) ? sessions.map((s) => ({ ...s })) : [];
  const claimed = new Set(claimedIds.filter(Boolean));
  for (const s of list) {
    if (s && s.agentSession) claimed.add(s.agentSession);
  }

  const ordered = [...list].sort((a, b) => (titleMatchStart(a) || 0) - (titleMatchStart(b) || 0));
  const matches = [];

  for (const tab of ordered) {
    const hadSession = Boolean(tab.agentSession);
    let row = hadSession ? rows.find((r) => r.id === tab.agentSession) || null : null;
    const started = titleMatchStart(tab);

    if (!hadSession && started) {
      const candidates = rows.filter(
        (r) => !claimed.has(r.id) && r.born && r.born >= started - FRESH_BIRTH_SLACK_MS,
      );
      row =
        tab.tmuxCreatedAt === undefined
          ? [...candidates].sort((a, b) => a.born - b.born)[0] || null
          : recoverRestoredRow(tab, candidates, ordered);
      if (row) {
        tab.agentSession = row.id;
        claimed.add(row.id);
      }
    }

    if (row) {
      matches.push({
        id: tab.id ?? null,
        session: tab.session ?? null,
        runtimeId,
        agentSession: row.id,
        title: row.title || null,
        at: row.at || 0,
        born: row.born || 0,
        newlyBound: !hadSession,
      });
    }
  }

  return { ok: true, matches };
}

module.exports = {
  MAX_PER_RUNTIME,
  MAX_TRANSCRIPT_BYTES,
  TRANSCRIPT_LINK_TAIL_BYTES,
  META_BYTES,
  MARK_BYTES,
  HEAD_BYTES,
  TAIL_BYTES,
  FRESH_BIRTH_SLACK_MS,
  RESTORED_TITLE_WINDOW_MS,
  slugForPath,
  dirSpellings,
  unquoteJsonString,
  lastRegexMatch,
  clipTitle,
  numericSubdirs,
  isFileInsideDir,
  readTailRaw,
  contentBlocksToText,
  normalizeLabel,
  extractMarkdownFileLinks,
  mergeLinkMaps,
  reconcileRuntimeSessions,
};
