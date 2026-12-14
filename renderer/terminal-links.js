(function initTerminalLinks(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.TabDeskTerminalLinks = api;
})(typeof window !== 'undefined' ? window : globalThis, () => {
  const CACHE_TTL_MS = 1500;
  const CACHE_MAX_ENTRIES = 256;
  const MAX_WRAPPED_ROWS = 16;
  const HIDE_AFTER_LEAVE_MS = 180;
  const HIDE_AFTER_POPOVER_MS = 120;

  const WEB_URL_RE = /https?:\/\/[^\s<>"'`)\]}]+/gi;
  const FILE_URI_RE = /^(?:file|vscode|vscode-insiders|cursor|windsurf|zed):\/\//i;
  const EDITOR_FILE_URI_RE =
    /^(vscode|vscode-insiders|cursor|windsurf|zed):\/\/file(\/[^?#]*)(?:\?[^#]*)?(#.*)?$/i;
  const TOKEN_RE = /[^\s<>"{}|\\^`]+/g;
  const LEADING_TRIM_RE = /^[([{'",;]+/;
  const TRAILING_PUNCT_CHARS = new Set(['.', ',', ';', ':', ']', '}', "'", '"', '`', '>']);
  const FILE_EXT_RE = /^[A-Za-z0-9._-]+\.[A-Za-z0-9]{1,12}$/;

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

  function parseFileUri(raw) {
    if (typeof raw !== 'string' || !FILE_URI_RE.test(raw) || raw.includes('\0')) return null;

    let protocol;
    let host;
    let rawPathname;
    let hash = '';
    const editorMatch = EDITOR_FILE_URI_RE.exec(raw);
    if (editorMatch) {
      protocol = `${editorMatch[1].toLowerCase()}:`;
      host = 'file';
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
      protocol = 'file:';
      host = (parsed.hostname || '').toLowerCase();
      if (host.includes('/') || host.includes('\\')) return null;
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
    if (!line) {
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
    return { raw, uri: raw, protocol, host, path: pathname, line, column, endLine };
  }

  function findWebUrlSpans(text) {
    const spans = [];
    WEB_URL_RE.lastIndex = 0;
    let match;
    while ((match = WEB_URL_RE.exec(text)) !== null) {
      spans.push([match.index, match.index + match[0].length]);
    }
    return spans;
  }

  function overlapsSpan(start, end, spans) {
    return spans.some(([left, right]) => start < right && end > left);
  }

  function countChar(str, ch) {
    let total = 0;
    for (let i = 0; i < str.length; i++) {
      if (str[i] === ch) total += 1;
    }
    return total;
  }

  function trimTokenBounds(text, start, end) {
    let left = start;
    let right = end;

    // Peel markdown link prefix like `[label](path)` -> `path)`
    const slice = text.slice(left, right);
    const mdSep = slice.indexOf('](');
    if (mdSep >= 0) left += mdSep + 2;

    const lead = LEADING_TRIM_RE.exec(text.slice(left, right));
    if (lead) left += lead[0].length;

    while (right > left) {
      const ch = text[right - 1];
      if (TRAILING_PUNCT_CHARS.has(ch)) {
        right -= 1;
        continue;
      }
      if (ch === ')') {
        const current = text.slice(left, right);
        if (countChar(current, ')') > countChar(current, '(')) {
          right -= 1;
          continue;
        }
      }
      break;
    }
    return { start: left, end: right };
  }

  function splitLocationSuffix(raw) {
    const hashIdx = raw.indexOf('#');
    if (hashIdx > 0) {
      const loc = parseHashLocation(raw.slice(hashIdx));
      if (loc.line) return { path: raw.slice(0, hashIdx), ...loc };
    }

    const parenMatch = /\((\d+)(?:,\s*(\d+))?\)$/.exec(raw);
    if (parenMatch && parenMatch.index > 0) {
      return {
        path: raw.slice(0, parenMatch.index),
        line: positiveInt(parenMatch[1]),
        column: positiveInt(parenMatch[2]),
        endLine: null,
      };
    }

    const colonRange = /:(\d+)-(\d+)$/.exec(raw);
    if (colonRange && colonRange.index > 0) {
      return {
        path: raw.slice(0, colonRange.index),
        line: positiveInt(colonRange[1]),
        column: null,
        endLine: positiveInt(colonRange[2]),
      };
    }

    const colonPos = /:(\d+)(?::(\d+))?$/.exec(raw);
    if (colonPos && colonPos.index > 0) {
      return {
        path: raw.slice(0, colonPos.index),
        line: positiveInt(colonPos[1]),
        column: positiveInt(colonPos[2]),
        endLine: null,
      };
    }

    return { path: raw, line: null, column: null, endLine: null };
  }

  function looksLikeFilePath(candidatePath) {
    if (!candidatePath || candidatePath.length < 2) return false;
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(candidatePath)) return false;
    if (
      candidatePath.startsWith('/') ||
      candidatePath.startsWith('~/') ||
      candidatePath.startsWith('./') ||
      candidatePath.startsWith('../')
    ) {
      return (
        candidatePath !== '/' &&
        candidatePath !== '~/' &&
        candidatePath !== './' &&
        candidatePath !== '../'
      );
    }
    if (candidatePath.includes('/')) {
      if (candidatePath.startsWith('//') || /^\d+\/\d+$/.test(candidatePath)) return false;
      return /[A-Za-z0-9._-]/.test(candidatePath);
    }
    return FILE_EXT_RE.test(candidatePath);
  }

  function extractFileCandidates(lineText) {
    if (typeof lineText !== 'string' || !lineText) return [];
    const webSpans = findWebUrlSpans(lineText);
    const candidates = [];
    TOKEN_RE.lastIndex = 0;

    let match;
    while ((match = TOKEN_RE.exec(lineText)) !== null) {
      const bounds = trimTokenBounds(lineText, match.index, match.index + match[0].length);
      if (bounds.end <= bounds.start) continue;
      if (overlapsSpan(bounds.start, bounds.end, webSpans)) continue;

      const raw = lineText.slice(bounds.start, bounds.end);
      if (FILE_URI_RE.test(raw)) {
        const parsed = parseFileUri(raw);
        if (parsed) {
          candidates.push({
            start: bounds.start,
            end: bounds.end,
            raw,
            uri: raw,
            path: parsed.path,
            line: parsed.line,
            column: parsed.column,
            endLine: parsed.endLine,
          });
        }
        continue;
      }

      const split = splitLocationSuffix(raw);
      if (!looksLikeFilePath(split.path)) continue;
      candidates.push({
        start: bounds.start,
        end: bounds.end,
        raw,
        uri: null,
        path: split.path,
        line: split.line,
        column: split.column,
        endLine: split.endLine,
      });
    }
    return candidates;
  }

  function appendLineCells(line, rowNumber, trimRight, chars, coords) {
    if (typeof line.getCell === 'function' && typeof line.length === 'number') {
      let lastNonEmpty = line.length;
      if (trimRight) {
        while (lastNonEmpty > 0) {
          const cell = line.getCell(lastNonEmpty - 1);
          const text = cell && cell.getChars();
          if (text && text !== ' ') break;
          lastNonEmpty -= 1;
        }
      }
      for (let col = 0; col < lastNonEmpty; col++) {
        const cell = line.getCell(col);
        if (!cell) continue;
        const width = typeof cell.getWidth === 'function' ? cell.getWidth() : 1;
        if (width === 0) continue;
        const underlined = Boolean(
          typeof cell.isUnderline === 'function' && cell.isUnderline() !== 0,
        );
        const text = cell.getChars() || ' ';
        for (let i = 0; i < text.length; i++) {
          chars.push(text[i]);
          coords.push({ x: col + 1, y: rowNumber, endX: col + width, underlined });
        }
      }
      return;
    }

    const str =
      typeof line.translateToString === 'function' ? line.translateToString(trimRight) : '';
    for (let i = 0; i < str.length; i++) {
      chars.push(str[i]);
      coords.push({ x: i + 1, y: rowNumber, endX: i + 1, underlined: false });
    }
  }

  function readLogicalLine(buffer, bufferLineNumber, maxWrap = MAX_WRAPPED_ROWS) {
    if (!buffer || typeof buffer.getLine !== 'function') return null;
    const targetIdx = bufferLineNumber - 1;
    const baseLine = buffer.getLine(targetIdx);
    if (!baseLine) return null;

    let startIdx = targetIdx;
    let stepsUp = 0;
    while (startIdx > 0 && stepsUp < maxWrap) {
      const current = buffer.getLine(startIdx);
      if (!current || !current.isWrapped) break;
      startIdx -= 1;
      stepsUp += 1;
    }

    let endIdx = targetIdx;
    while (endIdx - startIdx + 1 < maxWrap) {
      const next = buffer.getLine(endIdx + 1);
      if (!next || !next.isWrapped) break;
      endIdx += 1;
    }

    const chars = [];
    const coords = [];
    for (let idx = startIdx; idx <= endIdx; idx++) {
      const line = buffer.getLine(idx);
      if (!line) break;
      appendLineCells(line, idx + 1, idx === endIdx, chars, coords);
    }

    const text = chars.join('');
    return {
      text,
      coords,
      startLineNumber: startIdx + 1,
      endLineNumber: endIdx + 1,
      toBufferRange(startOffset, endOffset) {
        if (startOffset < 0 || endOffset <= startOffset || endOffset > coords.length) return null;
        const first = coords[startOffset];
        const last = coords[endOffset - 1];
        if (!first || !last) return null;
        return {
          start: { x: first.x, y: first.y },
          end: { x: last.endX, y: last.y },
        };
      },
    };
  }

  const TRIVIAL_UNDERLINE_RE = /^[\s─═_\-•·.,:;!?|/\\()[\]{}<>]+$/;

  function extractUnderlinedSpans(logical, excludedRanges = []) {
    if (!logical || !logical.text || !Array.isArray(logical.coords)) return [];
    const { text, coords } = logical;
    const spans = [];
    let i = 0;
    while (i < coords.length) {
      if (!coords[i] || !coords[i].underlined) {
        i += 1;
        continue;
      }
      let start = i;
      while (i < coords.length && coords[i] && coords[i].underlined) i += 1;
      let end = i;

      while (start < end && /\s/.test(text[start])) start += 1;
      while (end > start && /\s/.test(text[end - 1])) end -= 1;
      if (end - start < 2 || end - start > 200) continue;

      const label = text.slice(start, end);
      if (TRIVIAL_UNDERLINE_RE.test(label) || /^https?:\/\//i.test(label)) continue;
      if (overlapsSpan(start, end, excludedRanges)) continue;
      spans.push({ start, end, text: label });
    }
    return spans;
  }

  function rangeOverlapsLine(range, lineNumber) {
    return Boolean(range && range.start.y <= lineNumber && range.end.y >= lineNumber);
  }

  function locationSuffix(info) {
    if (!info || !info.line) return '';
    if (info.column) return `:${info.line}:${info.column}`;
    if (info.endLine) return `:${info.line}-${info.endLine}`;
    return `:${info.line}`;
  }

  function createLinkPopover({ term, termEl, t, onOpen, onCopyPath }) {
    let el = null;
    let pathEl = null;
    let locEl = null;
    let openBtn = null;
    let copyBtn = null;
    let current = null;
    let hideTimer = null;
    let disposed = false;

    const translate = (key, fallback) => {
      if (typeof t !== 'function') return fallback;
      const value = t(key);
      return value && value !== key ? value : fallback;
    };

    function clearHideTimer() {
      if (hideTimer) {
        clearTimeout(hideTimer);
        hideTimer = null;
      }
    }

    function hide() {
      clearHideTimer();
      current = null;
      if (el) el.classList.add('hidden');
    }

    function scheduleHide(delay = HIDE_AFTER_LEAVE_MS) {
      clearHideTimer();
      hideTimer = setTimeout(hide, delay);
    }

    function stopEvent(event) {
      event.stopPropagation();
      if (event.type === 'contextmenu') event.preventDefault();
    }

    function ensureElement() {
      if (el || disposed) return el;
      const host = (term && term.element) || termEl;
      if (!host) return null;

      el = document.createElement('div');
      el.className = 'term-link-popover xterm-hover hidden';
      el.setAttribute('role', 'group');

      const labelWrap = document.createElement('span');
      labelWrap.className = 'term-link-label';
      pathEl = document.createElement('span');
      pathEl.className = 'term-link-path';
      locEl = document.createElement('span');
      locEl.className = 'term-link-loc';
      labelWrap.append(pathEl, locEl);

      const actions = document.createElement('span');
      actions.className = 'term-link-actions';

      openBtn = document.createElement('button');
      openBtn.type = 'button';
      openBtn.className = 'term-link-btn term-link-open';
      openBtn.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        const target = current;
        hide();
        if (target) onOpen(target);
      });

      copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'term-link-btn term-link-copy';
      copyBtn.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        const target = current;
        hide();
        if (target && target.resolvedPath) onCopyPath(target.resolvedPath);
      });

      actions.append(openBtn, copyBtn);
      el.append(labelWrap, actions);

      el.addEventListener('mouseenter', clearHideTimer);
      el.addEventListener('mouseleave', () => scheduleHide(HIDE_AFTER_POPOVER_MS));
      el.addEventListener('mousedown', stopEvent);
      el.addEventListener('mouseup', stopEvent);
      el.addEventListener('contextmenu', stopEvent);

      host.appendChild(el);
      return el;
    }

    function positionAt(event) {
      const host = (term && term.element) || termEl;
      if (!el || !host || !event) return;
      const hostRect = host.getBoundingClientRect ? host.getBoundingClientRect() : null;
      if (!hostRect || !hostRect.width || !hostRect.height) return;

      const x = (event.clientX || 0) - hostRect.left;
      const y = (event.clientY || 0) - hostRect.top;
      const popWidth = el.offsetWidth || 240;
      const popHeight = el.offsetHeight || 32;
      const margin = 8;

      const left = Math.max(margin, Math.min(x - 12, hostRect.width - popWidth - margin));
      const aboveTop = y - popHeight - 10;
      const top =
        aboveTop >= margin ? aboveTop : Math.min(y + 18, hostRect.height - popHeight - margin);

      el.style.left = `${Math.round(left)}px`;
      el.style.top = `${Math.round(Math.max(margin, top))}px`;
    }

    function show(event, info) {
      if (disposed || !info || !info.resolvedPath) return;
      const node = ensureElement();
      if (!node) return;
      clearHideTimer();
      current = info;

      pathEl.textContent = info.resolvedPath;
      pathEl.title = info.resolvedPath;
      const loc = locationSuffix(info);
      locEl.textContent = loc;
      locEl.classList.toggle('hidden', !loc);
      openBtn.textContent = translate('link.open', 'Open');
      copyBtn.textContent = translate('link.copyPath', 'Copy path');

      node.classList.remove('hidden');
      positionAt(event);
    }

    const onWheel = () => hide();
    const onKeyDown = () => hide();
    if (termEl) {
      termEl.addEventListener('wheel', onWheel, { passive: true });
      termEl.addEventListener('keydown', onKeyDown, true);
    }
    const scrollSub = term && typeof term.onScroll === 'function' ? term.onScroll(hide) : null;

    function dispose() {
      disposed = true;
      hide();
      if (termEl) {
        termEl.removeEventListener('wheel', onWheel);
        termEl.removeEventListener('keydown', onKeyDown, true);
      }
      if (scrollSub && typeof scrollSub.dispose === 'function') scrollSub.dispose();
      if (el) {
        el.remove();
        el = null;
      }
    }

    return { show, hide, scheduleHide, dispose };
  }

  function attachTerminalLinks({
    term,
    termEl,
    getCwd,
    getProjectCwd,
    getRuntimeId,
    getAgent,
    getAgentSession,
    api,
    t,
    onOpenResult,
    onCopyPath,
    onOpenWebLink,
  }) {
    const cache = new Map();
    let disposed = false;

    function cacheKey(cwd, candidatePath) {
      return `${cwd || ''}\0${candidatePath}`;
    }

    function readCache(key) {
      const entry = cache.get(key);
      if (!entry) return null;
      if (Date.now() > entry.expiresAt) {
        cache.delete(key);
        return null;
      }
      return entry.value;
    }

    function writeCache(key, value) {
      if (cache.size >= CACHE_MAX_ENTRIES) {
        const oldest = cache.keys().next().value;
        if (oldest !== undefined) cache.delete(oldest);
      }
      cache.set(key, { value, expiresAt: Date.now() + CACHE_TTL_MS });
    }

    async function resolveBatch({
      cwd,
      projectPath,
      runtimeId,
      agent,
      agentSession,
      candidates,
      labels,
    }) {
      const effectiveRuntime = runtimeId !== undefined ? runtimeId : agent || null;
      const candidateList = Array.isArray(candidates) ? candidates : [];
      const labelList = Array.isArray(labels) ? labels : [];
      const resolvedCandidates = new Array(candidateList.length).fill(null);
      const resolvedLabels = new Array(labelList.length).fill(null);
      const pendingCandidates = [];
      const pendingLabels = [];

      for (let i = 0; i < candidateList.length; i++) {
        const item = candidateList[i];
        const key = cacheKey(cwd, item.uri || item.path);
        const hit = readCache(key);
        if (hit) resolvedCandidates[i] = hit;
        else pendingCandidates.push({ index: i, key, candidate: item });
      }

      for (let i = 0; i < labelList.length; i++) {
        const item = labelList[i];
        const key = `label\0${effectiveRuntime || ''}\0${agentSession || ''}\0${cwd || ''}\0${item.text}`;
        const hit = readCache(key);
        if (hit) resolvedLabels[i] = hit;
        else pendingLabels.push({ index: i, key, label: item });
      }

      if (
        (pendingCandidates.length || pendingLabels.length) &&
        api &&
        typeof api.resolveTerminalLinks === 'function'
      ) {
        try {
          const response = await api.resolveTerminalLinks({
            cwd,
            projectPath,
            runtimeId: effectiveRuntime,
            agent: effectiveRuntime,
            agentSession,
            candidates: pendingCandidates.map(({ candidate }) => ({
              path: candidate.path,
              uri: candidate.uri,
            })),
            labels: pendingLabels.map(({ label }) => ({ text: label.text })),
          });
          const results = response && Array.isArray(response.results) ? response.results : [];
          for (let i = 0; i < pendingCandidates.length; i++) {
            const value = results[i] || { exists: false, resolvedPath: '' };
            writeCache(pendingCandidates[i].key, value);
            resolvedCandidates[pendingCandidates[i].index] = value;
          }
          const labelResults =
            response && Array.isArray(response.labelResults) ? response.labelResults : [];
          for (let i = 0; i < pendingLabels.length; i++) {
            const value = labelResults[i] || { exists: false, resolvedPath: '' };
            writeCache(pendingLabels[i].key, value);
            resolvedLabels[pendingLabels[i].index] = value;
          }
        } catch (_) {
          for (const entry of pendingCandidates) {
            resolvedCandidates[entry.index] = { exists: false, resolvedPath: '' };
          }
          for (const entry of pendingLabels) {
            resolvedLabels[entry.index] = { exists: false, resolvedPath: '' };
          }
        }
      }
      return { results: resolvedCandidates, labelResults: resolvedLabels };
    }

    async function resolveMany(cwd, candidates) {
      const { results } = await resolveBatch({ cwd, candidates, labels: [] });
      return results;
    }

    function hasActiveSelection() {
      return Boolean(term && typeof term.hasSelection === 'function' && term.hasSelection());
    }

    async function openLink(info) {
      if (disposed || !info || !api || typeof api.openTerminalFile !== 'function') return;
      try {
        const result = await api.openTerminalFile({
          target: info.resolvedPath || info.path,
          uri: info.uri || null,
          cwd: typeof getCwd === 'function' ? getCwd() : '',
          projectPath: typeof getProjectCwd === 'function' ? getProjectCwd() : '',
          line: info.line || null,
          column: info.column || null,
          endLine: info.endLine || null,
        });
        if (!disposed && typeof onOpenResult === 'function') onOpenResult(result);
      } catch (_) {
        if (!disposed && typeof onOpenResult === 'function') {
          onOpenResult({
            ok: false,
            reason: 'open-failed',
            resolvedPath: info.resolvedPath || info.path || '',
          });
        }
      }
    }

    const popover = createLinkPopover({
      term,
      termEl,
      t,
      onOpen: openLink,
      onCopyPath: (resolvedPath) => {
        if (typeof onCopyPath === 'function') onCopyPath(resolvedPath);
      },
    });

    const providerSub =
      term && typeof term.registerLinkProvider === 'function'
        ? term.registerLinkProvider({
            provideLinks(bufferLineNumber, callback) {
              if (disposed) {
                callback(undefined);
                return;
              }
              const logical = readLogicalLine(term.buffer && term.buffer.active, bufferLineNumber);
              if (!logical || !logical.text) {
                callback(undefined);
                return;
              }

              const rawCandidates = extractFileCandidates(logical.text);
              const excludedRanges = [
                ...findWebUrlSpans(logical.text),
                ...rawCandidates.map((c) => [c.start, c.end]),
              ];
              const rawLabels = extractUnderlinedSpans(logical, excludedRanges);

              const visibleCandidates = [];
              for (const candidate of rawCandidates) {
                const range = logical.toBufferRange(candidate.start, candidate.end);
                if (rangeOverlapsLine(range, bufferLineNumber)) {
                  visibleCandidates.push({ candidate, range });
                }
              }

              const visibleLabels = [];
              for (const span of rawLabels) {
                const range = logical.toBufferRange(span.start, span.end);
                if (rangeOverlapsLine(range, bufferLineNumber)) {
                  visibleLabels.push({ span, range });
                }
              }

              if (!visibleCandidates.length && !visibleLabels.length) {
                callback(undefined);
                return;
              }

              const cwd = typeof getCwd === 'function' ? getCwd() : '';
              const projectPath = typeof getProjectCwd === 'function' ? getProjectCwd() : '';
              const runtimeId =
                typeof getRuntimeId === 'function'
                  ? getRuntimeId()
                  : typeof getAgent === 'function'
                    ? getAgent()
                    : null;
              const agentSession = typeof getAgentSession === 'function' ? getAgentSession() : null;

              const makeLink = (range, text, info) => ({
                range,
                text,
                activate: () => {
                  if (hasActiveSelection()) return;
                  popover.hide();
                  openLink(info);
                },
                hover: (event) => popover.show(event, info),
                leave: () => popover.scheduleHide(),
              });

              resolveBatch({
                cwd,
                projectPath,
                runtimeId,
                agentSession,
                candidates: visibleCandidates.map((entry) => entry.candidate),
                labels: visibleLabels.map((entry) => entry.span),
              }).then(({ results, labelResults }) => {
                if (disposed) {
                  callback(undefined);
                  return;
                }
                const links = [];
                for (let i = 0; i < visibleCandidates.length; i++) {
                  const res = results[i];
                  if (!res || !res.exists || !res.resolvedPath) continue;
                  const { candidate, range } = visibleCandidates[i];
                  links.push(
                    makeLink(range, candidate.raw, {
                      raw: candidate.raw,
                      uri: candidate.uri,
                      path: candidate.path,
                      resolvedPath: res.resolvedPath,
                      kind: res.kind,
                      line: candidate.line || res.line || null,
                      column: candidate.column || res.column || null,
                      endLine: candidate.endLine || res.endLine || null,
                    }),
                  );
                }
                for (let i = 0; i < visibleLabels.length; i++) {
                  const res = labelResults[i];
                  if (!res || !res.exists || !res.resolvedPath) continue;
                  const { span, range } = visibleLabels[i];
                  links.push(
                    makeLink(range, span.text, {
                      raw: span.text,
                      uri: null,
                      path: res.resolvedPath,
                      resolvedPath: res.resolvedPath,
                      kind: res.kind,
                      line: res.line || null,
                      column: res.column || null,
                      endLine: res.endLine || null,
                    }),
                  );
                }
                callback(links.length ? links : undefined);
              });
            },
          })
        : null;

    let oscHoverToken = 0;
    const linkHandler = {
      allowNonHttpProtocols: true,
      activate(_event, uri) {
        if (hasActiveSelection()) return;
        if (/^https?:\/\//i.test(uri)) {
          if (typeof onOpenWebLink === 'function') onOpenWebLink(uri);
          return;
        }
        const parsed = parseFileUri(uri);
        if (parsed) {
          popover.hide();
          openLink({
            raw: uri,
            uri,
            path: parsed.path,
            resolvedPath: parsed.path,
            line: parsed.line,
            column: parsed.column,
            endLine: parsed.endLine,
          });
        }
      },
      hover(event, uri) {
        const parsed = parseFileUri(uri);
        if (!parsed) return;
        const token = ++oscHoverToken;
        const cwd = typeof getCwd === 'function' ? getCwd() : '';
        resolveMany(cwd, [parsed]).then(([res]) => {
          if (disposed || token !== oscHoverToken) return;
          if (
            parsed.protocol === 'file:' &&
            parsed.host &&
            parsed.host !== 'localhost' &&
            (!res || !res.resolvedPath)
          ) {
            return;
          }
          const resolvedPath = (res && res.resolvedPath) || parsed.path;
          popover.show(event, {
            raw: uri,
            uri,
            path: parsed.path,
            resolvedPath,
            kind: res && res.kind ? res.kind : null,
            line: parsed.line || (res && res.line) || null,
            column: parsed.column || (res && res.column) || null,
            endLine: parsed.endLine || (res && res.endLine) || null,
          });
        });
      },
      leave() {
        oscHoverToken += 1;
        popover.scheduleHide();
      },
    };

    function dispose() {
      disposed = true;
      oscHoverToken += 1;
      popover.dispose();
      if (providerSub && typeof providerSub.dispose === 'function') providerSub.dispose();
      cache.clear();
    }

    return { linkHandler, dispose };
  }

  return {
    attachTerminalLinks,
    createLinkPopover,
    extractFileCandidates,
    extractUnderlinedSpans,
    parseFileUri,
    readLogicalLine,
  };
});
