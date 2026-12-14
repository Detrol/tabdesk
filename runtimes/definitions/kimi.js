const path = require('path');
const kit = require('../kit');
const sessionsKit = require('../sessions-kit');

const EFFORT_LEVELS = ['low', 'high', 'max'];
const EFFORT_CHOICES = [kit.DEFAULT_CHOICE, ...EFFORT_LEVELS.map((id) => kit.optionChoice(id))];

function homeDir(ctx) {
  return kit.resolveEnvDir(ctx, 'KIMI_CODE_HOME', '.kimi-code');
}

function configFile(ctx) {
  return path.join(homeDir(ctx), 'config.toml');
}

function readKimiIndex(ctx) {
  const raw = kit.readText(path.join(homeDir(ctx), 'session_index.jsonl'));
  if (!raw) return [];
  const out = [];
  for (const line of raw.split('\n')) {
    if (!line.startsWith('{')) continue;
    let row;
    try {
      row = JSON.parse(line);
    } catch (_) {
      continue;
    }
    if (!row || typeof row !== 'object') continue;
    const sessionId = typeof row.sessionId === 'string' ? row.sessionId : '';
    const sessionDir = typeof row.sessionDir === 'string' ? row.sessionDir : '';
    const workDir = typeof row.workDir === 'string' ? row.workDir : '';
    if (!sessionId || !sessionDir) continue;
    out.push({ sessionId, sessionDir, workDir });
  }
  return out;
}

function resolveKimiSessionDir(ctx, rawSessionDir) {
  const base = homeDir(ctx);
  return path.isAbsolute(rawSessionDir) ? rawSessionDir : path.join(base, rawSessionDir);
}

function kimiWirePath(sessionDir) {
  return path.join(sessionDir, 'agents', 'main', 'wire.jsonl');
}

async function listKimiSessions(ctx, cwd) {
  const spellings = new Set(kit.spellingsOf(cwd));
  if (!spellings.size) return [];
  const rows = readKimiIndex(ctx);
  const out = [];
  for (const row of rows) {
    if (!spellings.has(row.workDir)) continue;
    const id = row.sessionId;
    if (!kit.SAFE_SESSION_ID.test(id)) continue;
    const sessionDir = resolveKimiSessionDir(ctx, row.sessionDir);
    const state = kit.readJson(path.join(sessionDir, 'state.json')) || {};
    const titleRaw = state.title || state.lastPrompt || null;
    const at = Date.parse(state.updatedAt || '') || 0;
    const born = Date.parse(state.createdAt || '') || 0;
    out.push({
      id,
      title: sessionsKit.clipTitle(titleRaw),
      at,
      born,
    });
  }
  out.sort((a, b) => b.at - a.at);
  return out.slice(0, sessionsKit.MAX_PER_RUNTIME);
}

function readKimiTranscript(ctx, { cwd, sessionId }) {
  if (!cwd) return null;
  const spellings = new Set(kit.spellingsOf(cwd));
  if (!spellings.size) return null;
  const rows = readKimiIndex(ctx);
  const hit = rows.find((r) => r.sessionId === sessionId && spellings.has(r.workDir));
  if (!hit) return null;
  const wire = kimiWirePath(resolveKimiSessionDir(ctx, hit.sessionDir));
  const raw = sessionsKit.readTailRaw(wire, sessionsKit.MAX_TRANSCRIPT_BYTES);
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
    if (!rec || typeof rec !== 'object') continue;

    if (rec.type === 'turn.prompt' && Array.isArray(rec.input)) {
      const parts = [];
      for (const block of rec.input) {
        if (block && block.type === 'text' && typeof block.text === 'string')
          parts.push(block.text);
      }
      const body = parts.join('\n').trim();
      if (body) out.push(`\n› ${body}\n`);
      continue;
    }

    if (rec.type === 'context.append_loop_event' && rec.event && typeof rec.event === 'object') {
      const ev = rec.event;
      if (ev.type === 'tool.call') {
        const name = ev.name || ev.toolName || 'tool';
        out.push(`[${name}]`);
        continue;
      }
      if (ev.type === 'content.part' && ev.part && typeof ev.part === 'object') {
        const part = ev.part;
        if (part.type === 'text' && typeof part.text === 'string') {
          const body = part.text.trim();
          if (body) out.push(body);
        }
      }
    }
  }
  return out.length ? out.join('\n') : null;
}

function extractKimiLinksFromWire(wireFile) {
  const raw = sessionsKit.readTailRaw(wireFile, sessionsKit.TRANSCRIPT_LINK_TAIL_BYTES);
  const map = new Map();
  if (!raw) return map;
  let pending = '';
  const flush = () => {
    if (pending) {
      sessionsKit.extractMarkdownFileLinks(pending, map);
      pending = '';
    }
  };

  for (const line of raw.split('\n')) {
    if (!line.startsWith('{')) continue;
    let rec;
    try {
      rec = JSON.parse(line);
    } catch (_) {
      continue;
    }
    if (!rec || typeof rec !== 'object') continue;
    if (rec.type === 'turn.prompt') {
      flush();
      continue;
    }
    if (rec.type === 'context.append_loop_event' && rec.event && typeof rec.event === 'object') {
      const ev = rec.event;
      if (ev.type === 'content.part' && ev.part && ev.part.type === 'text') {
        if (typeof ev.part.text === 'string') pending += ev.part.text;
      } else if (ev.type === 'tool.call') {
        flush();
      }
    }
  }
  flush();
  return map;
}

function extractKimiFileLinks(ctx, { cwd, projectPath, sessionId }) {
  const spellings = new Set(sessionsKit.dirSpellings(cwd, projectPath));
  if (!spellings.size) return [];
  const rows = readKimiIndex(ctx).filter(
    (r) => spellings.has(r.workDir) && kit.SAFE_SESSION_ID.test(r.sessionId),
  );
  if (!rows.length) return [];

  const wireFiles = [];
  if (sessionId) {
    const hit = rows.find((r) => r.sessionId === sessionId);
    if (hit) wireFiles.push(kimiWirePath(resolveKimiSessionDir(ctx, hit.sessionDir)));
  } else {
    const scored = rows.map((row) => {
      const dir = resolveKimiSessionDir(ctx, row.sessionDir);
      const state = kit.readJson(path.join(dir, 'state.json')) || {};
      return { wire: kimiWirePath(dir), at: Date.parse(state.updatedAt || '') || 0 };
    });
    scored.sort((a, b) => b.at - a.at);
    for (const entry of scored.slice(0, 2)) {
      if (!wireFiles.includes(entry.wire)) wireFiles.push(entry.wire);
    }
  }

  return sessionsKit.mergeLinkMaps(wireFiles.map(extractKimiLinksFromWire));
}

function modelsFromConfig(ctx) {
  const text = kit.readText(configFile(ctx));
  if (!text) return [];
  const models = [];
  const re = /^\[models\."([^"]+)"\]/gm;
  let m;
  while ((m = re.exec(text))) {
    if (kit.SAFE_ID.test(m[1])) models.push(kit.optionChoice(m[1]));
  }
  return models;
}

async function discoverModels(ctx) {
  const cacheKey = `kimi:model:${homeDir(ctx)}`;
  const hit = ctx.choiceCache.get(cacheKey, ctx.clock);
  if (hit) return hit;

  let models = [];
  const res = await ctx.execCli('kimi', ['provider', 'list', '--json'], {
    timeout: 15000,
    maxBuffer: 4 * 1024 * 1024,
  });
  if (res.ok && res.stdout) {
    try {
      const data = JSON.parse(res.stdout);
      const map = data && data.models && typeof data.models === 'object' ? data.models : null;
      if (map) {
        for (const [id, meta] of Object.entries(map)) {
          if (!kit.SAFE_ID.test(id)) continue;
          const label =
            meta && typeof meta.displayName === 'string' && meta.displayName
              ? meta.displayName
              : id;
          models.push(kit.optionChoice(id, label, null));
        }
      }
    } catch (_) {
      /* fall through to config fallback */
    }
  }
  if (models.length === 0) models = modelsFromConfig(ctx);

  const choices = [kit.DEFAULT_MODEL_CHOICE, ...models];
  return ctx.choiceCache.set(cacheKey, choices, ctx.clock);
}

module.exports = {
  id: 'kimi',
  label: 'Kimi Code',
  bin: 'kimi',
  hint: 'agent.hint.kimi',
  binDirs: ['.kimi-code/bin'],
  homeDir,
  launch: {
    baseArgs: ['--auto'],
    resumeArgs: ['--session', '{id}'],
    continueArgs: ['--continue'],
  },
  instructions: {
    project: 'AGENTS.md',
    global: (ctx) => path.join(homeDir(ctx), 'AGENTS.md'),
  },
  syncProtected: ['AGENTS.md', '.kimi-code', '.agents'],
  tui: {
    nativeSelection: false,
    dedupeRedraws: false,
  },
  sessions: {
    list: listKimiSessions,
    readTranscript: readKimiTranscript,
    extractFileLinks: extractKimiFileLinks,
  },
  options: [
    {
      id: 'model',
      labelKey: 'bar.model',
      order: 10,
      onDefault: 'omit',
      choices: discoverModels,
      readDefault(ctx) {
        const text = kit.readText(configFile(ctx));
        const val = kit.tomlTopKey(text, 'default_model');
        return val && kit.SAFE_ID.test(val) ? val : 'default';
      },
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
        if (!text) return 'default';
        const val = kit.tomlTableKey(text, 'thinking', 'effort') || kit.tomlTopKey(text, 'effort');
        return val && kit.SAFE_LEVEL.test(val) && EFFORT_LEVELS.includes(val) ? val : 'default';
      },
      configFiles: (ctx) => [configFile(ctx)],
      validate: (value) => EFFORT_LEVELS.includes(value),
      apply: (value) => ({ env: { KIMI_MODEL_THINKING_EFFORT: value } }),
    },
  ],
};
