const fs = require('fs');
const path = require('path');
const kit = require('../kit');
const quotaKit = require('../quota-kit');
const sessionsKit = require('../sessions-kit');

const EFFORT_LEVELS = ['low', 'high', 'max'];
const EFFORT_CHOICES = [kit.DEFAULT_CHOICE, ...EFFORT_LEVELS.map((id) => kit.optionChoice(id))];
const KIMI_CLIENT_ID = '17e5f671-d194-4dfb-9706-5516cb48c098';
const KIMI_SKEW_S = 60;
const CURRENCY_RE = /^[A-Z]{3}$/;

const rotatedFingerprints = new WeakMap();

function rotationMapFor(ctx) {
  let map = rotatedFingerprints.get(ctx);
  if (!map) {
    map = new Map();
    rotatedFingerprints.set(ctx, map);
  }
  return map;
}

function homeDir(ctx) {
  return kit.resolveEnvDir(ctx, 'KIMI_CODE_HOME', '.kimi-code');
}

function configFile(ctx) {
  return path.join(homeDir(ctx), 'config.toml');
}

function credsFile(ctx) {
  return path.join(homeDir(ctx), 'credentials', 'kimi-code.json');
}

function rawCredentialHash(ctx) {
  const fromEnv = ctx && ctx.env && ctx.env.KIMI_CODE_OAUTH_TOKEN;
  if (typeof fromEnv === 'string' && fromEnv) {
    return `env:${quotaKit.fingerprintOf(fromEnv)}`;
  }
  const creds = kit.readJson(credsFile(ctx));
  if (!creds || typeof creds !== 'object') return null;
  const key =
    (typeof creds.refresh_token === 'string' && creds.refresh_token) ||
    (typeof creds.access_token === 'string' && creds.access_token) ||
    null;
  return key ? `file:${quotaKit.fingerprintOf(key)}` : null;
}

function kimiFingerprint(ctx) {
  const raw = rawCredentialHash(ctx);
  if (!raw) return null;
  const map = rotationMapFor(ctx);
  return map.get(raw) || raw;
}

async function refreshKimiToken(ctx, refreshToken, oldRawHash) {
  if (!refreshToken || typeof refreshToken !== 'string') return null;
  const env = (ctx && ctx.env) || {};
  const oauthHost = (
    env.KIMI_CODE_OAUTH_HOST ||
    env.KIMI_OAUTH_HOST ||
    'https://auth.kimi.com'
  ).replace(/\/+$/, '');

  const body = new URLSearchParams({
    client_id: KIMI_CLIENT_ID,
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
  }).toString();

  const res = await quotaKit.safeFetchJson(ctx, `${oauthHost}/api/oauth/token`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json',
    },
    body,
    timeout: 15000,
  });
  if (!res.ok || !res.data || typeof res.data !== 'object') return null;

  const access = res.data.access_token;
  if (typeof access !== 'string' || !access) return null;

  const nowS = Math.floor(kit.nowOf(ctx.clock) / 1000);
  const expiresIn = Number(res.data.expires_in);
  const ttl = Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : 900;
  const nextRefresh =
    typeof res.data.refresh_token === 'string' && res.data.refresh_token
      ? res.data.refresh_token
      : refreshToken;
  const next = {
    access_token: access,
    refresh_token: nextRefresh,
    expires_in: Number.isFinite(expiresIn) ? expiresIn : 900,
    expires_at: nowS + ttl,
    scope: typeof res.data.scope === 'string' ? res.data.scope : 'kimi-code',
    token_type: typeof res.data.token_type === 'string' ? res.data.token_type : 'Bearer',
  };

  quotaKit.writeJsonAtomic(credsFile(ctx), next, { dirMode: 0o700, fileMode: 0o600 });

  const newRawHash = `file:${quotaKit.fingerprintOf(nextRefresh || access)}`;
  if (oldRawHash && newRawHash !== oldRawHash) {
    const map = rotationMapFor(ctx);
    const canonical = map.get(oldRawHash) || oldRawHash;
    map.set(newRawHash, canonical);
  }
  return next.access_token;
}

async function resolveKimiAccessToken(ctx) {
  const fromEnv = ctx && ctx.env && ctx.env.KIMI_CODE_OAUTH_TOKEN;
  if (typeof fromEnv === 'string' && fromEnv) return fromEnv;

  const creds = kit.readJson(credsFile(ctx));
  if (!creds || typeof creds !== 'object') return null;

  const access = typeof creds.access_token === 'string' ? creds.access_token : null;
  const refresh = typeof creds.refresh_token === 'string' ? creds.refresh_token : null;
  const exp = quotaKit.toInt(creds.expires_at);
  const nowS = Math.floor(kit.nowOf(ctx.clock) / 1000);
  if (access && exp !== null && exp > nowS + KIMI_SKEW_S) return access;

  if (refresh) {
    const oldHash = rawCredentialHash(ctx);
    const fresh = await refreshKimiToken(ctx, refresh, oldHash);
    if (fresh) return fresh;
  }
  return access || null;
}

function windowFromDetail(detail) {
  if (!detail || typeof detail !== 'object') return null;
  const limit = quotaKit.toInt(detail.limit);
  let used = quotaKit.toInt(detail.used);
  if (used === null) {
    const remaining = quotaKit.toInt(detail.remaining);
    if (remaining !== null && limit !== null) used = limit - remaining;
  }
  if (used === null || limit === null || limit <= 0) return null;
  return {
    pct: quotaKit.toPct((used / limit) * 100),
    resetsAt: quotaKit.toReset(detail.resetTime || detail.reset_at || detail.resetAt),
    severity: null,
    label: null,
  };
}

function minutesOf(win) {
  if (!win || typeof win !== 'object') return null;
  const duration = quotaKit.toInt(win.duration);
  if (duration === null) return null;
  const unit = String(win.timeUnit || win.time_unit || '').toUpperCase();
  if (unit.includes('MINUTE')) return duration;
  if (unit.includes('HOUR')) return duration * 60;
  if (unit.includes('DAY')) return duration * 1440;
  if (unit.includes('SECOND')) return Math.round(duration / 60);
  return duration;
}

function normalizeKimiQuota(body) {
  if (!body || typeof body !== 'object') return null;
  const windows = {};

  const week = windowFromDetail(body.usage);
  if (week) windows.week = week;

  if (Array.isArray(body.limits)) {
    for (const item of body.limits) {
      if (!item || typeof item !== 'object') continue;
      const detail = item.detail && typeof item.detail === 'object' ? item.detail : item;
      const mins = minutesOf(item.window);
      if (mins !== null && mins >= 240 && mins <= 360) {
        const session = windowFromDetail(detail);
        if (session && !windows.session) windows.session = session;
      }
    }
  }

  const wallet = body.boosterWallet;
  const remaining =
    wallet && wallet.balance && wallet.balance.type === 'BOOSTER'
      ? quotaKit.toInt(wallet.balance.amountLeft)
      : null;
  if (remaining !== null && remaining >= 0) {
    const currency =
      (wallet.monthlyChargeLimit && wallet.monthlyChargeLimit.currency) ||
      (wallet.monthlyUsed && wallet.monthlyUsed.currency) ||
      'USD';
    if (typeof currency === 'string' && CURRENCY_RE.test(currency)) {
      const cents = remaining / 1e6;
      windows.credits = {
        balance: (cents > 0 && cents < 1 ? 1 : Math.round(cents)) / 100,
        currency,
      };
    }
  }

  return Object.keys(windows).length > 0 ? windows : null;
}

async function fetchKimiQuota(ctx) {
  const token = await resolveKimiAccessToken(ctx);
  if (!token) return { ok: false, reason: 'no-token' };

  const baseUrl = (
    (ctx.env && ctx.env.KIMI_CODE_BASE_URL) ||
    'https://api.kimi.com/coding/v1'
  ).replace(/\/+$/, '');
  const res = await quotaKit.safeFetchJson(ctx, `${baseUrl}/usages`, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/json',
    },
    timeout: 15000,
  });
  if (!res.ok) return { ok: false, reason: res.reason };
  const windows = normalizeKimiQuota(res.data);
  if (!windows) return { ok: false, reason: 'shape' };
  return { ok: true, ...windows };
}

async function parseKimiWireUsage(wireFile, fallbackMs) {
  const days = {};
  let msgs = 0;
  let lastDay = quotaKit.localDay(fallbackMs);

  await quotaKit.streamJsonLines(wireFile, (line) => {
    if (!line.startsWith('{')) return;
    let rec;
    try {
      rec = JSON.parse(line);
    } catch (_) {
      return;
    }
    if (!rec || typeof rec !== 'object') return;
    const ts = quotaKit.normalizeTimestampMs(rec.timestamp || rec.createdAt, fallbackMs);
    const dayKey = quotaKit.localDay(ts) || lastDay;
    lastDay = dayKey;

    if (rec.type === 'turn.prompt') {
      msgs += 1;
      quotaKit.addDayBucket(days, dayKey, 0, 1, 0);
      return;
    }
    const u = rec.usage || (rec.event && rec.event.usage);
    if (u && typeof u === 'object') {
      const tokens =
        (Number(u.input_tokens) || 0) +
        (Number(u.output_tokens) || 0) +
        (Number(u.prompt_tokens) || 0) +
        (Number(u.completion_tokens) || 0);
      if (tokens > 0) quotaKit.addDayBucket(days, dayKey, tokens, 0, 0);
    }
  });

  if (lastDay && (msgs > 0 || Object.keys(days).length > 0)) {
    quotaKit.addDayBucket(days, lastDay, 0, 0, 1);
  }
  return days;
}

async function collectKimiLocalUsage(ctx, fileCache) {
  const root = homeDir(ctx);
  const raw = kit.readText(path.join(root, 'session_index.jsonl'));
  if (!raw) return {};
  const combined = {};
  const fallbackMs = kit.nowOf(ctx.clock);
  const seenSessions = new Set();

  for (const line of raw.split('\n')) {
    if (!line.startsWith('{')) continue;
    let row;
    try {
      row = JSON.parse(line);
    } catch (_) {
      continue;
    }
    if (!row || !row.sessionId || !row.sessionDir || seenSessions.has(row.sessionId)) continue;
    seenSessions.add(row.sessionId);

    const sessionDir = path.isAbsolute(row.sessionDir)
      ? row.sessionDir
      : path.join(root, row.sessionDir);
    const state = kit.readJson(path.join(sessionDir, 'state.json')) || {};
    const stateTs = quotaKit.normalizeTimestampMs(state.updatedAt || state.createdAt, fallbackMs);
    const wireFile = path.join(sessionDir, 'agents', 'main', 'wire.jsonl');

    let st = null;
    try {
      st = fs.statSync(wireFile);
    } catch (_) {
      st = null;
    }
    if (st && st.isFile()) {
      const days = await fileCache.read(wireFile, st, () =>
        parseKimiWireUsage(wireFile, stateTs || st.mtimeMs || fallbackMs),
      );
      quotaKit.mergeDayMaps(combined, days);
    } else if (state.updatedAt || state.createdAt) {
      quotaKit.addDayBucket(combined, quotaKit.localDay(stateTs), 0, 0, 1);
    }
  }
  return combined;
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
        if (block && block.type === 'text' && typeof block.text === 'string') {
          parts.push(block.text);
        }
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
  updates: {
    versionArgs: ['--version'],
    upgrade: kit.staticUpgrade('kimi', ['upgrade']),
  },
  sessions: {
    list: listKimiSessions,
    readTranscript: readKimiTranscript,
    extractFileLinks: extractKimiFileLinks,
  },
  quota: {
    fingerprint: kimiFingerprint,
    fetch: fetchKimiQuota,
  },
  localUsage: {
    collect: collectKimiLocalUsage,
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
  extensions: {
    envVars: ['KIMI_CODE_HOME', 'KIMI_HOME'],
    pluginUnavailableWarning:
      'Kimi plugins are only exposed through its interactive manager; this runtime has no confirmed noninteractive inventory or action API.',
    skills: {
      globalRoot: (ctx) => path.join(homeDir(ctx), 'skills'),
      projectRoot: (_ctx, projectPath) => path.join(projectPath, '.kimi-code', 'skills'),
      sharedScopes: ['global', 'project'],
      sharedLinkScopes: [],
      nativeToggle: false,
    },
    plugins: null,
  },
};
