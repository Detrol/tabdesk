const crypto = require('crypto');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const kit = require('../kit');
const quotaKit = require('../quota-kit');
const sessionsKit = require('../sessions-kit');

const AUTONOMY_LEVELS = ['low', 'medium', 'high'];
const AUTONOMY_FALLBACK = 'medium';
const AUTONOMY_CHOICES = [kit.DEFAULT_CHOICE, ...AUTONOMY_LEVELS.map((id) => kit.optionChoice(id))];

const KEYTAR_SERVICE = 'Factory CLI';
const KEYTAR_ACCOUNT = 'auth-encryption-key';
const FACTORY_API_DEFAULT = 'https://api.factory.ai';
const JWT_SKEW_S = 60;

const tokenCaches = new WeakMap();

function homeDir(ctx) {
  return path.join(path.resolve(ctx.homeDir), '.factory');
}

function settingsFile(ctx) {
  return path.join(homeDir(ctx), 'settings.json');
}

function keyringFile(ctx) {
  const override = ctx && ctx.env && ctx.env.TABDESK_KEYRING_FILE;
  if (typeof override === 'string' && override.trim()) {
    return kit.expandHome(ctx.homeDir, override);
  }
  return path.join(homeDir(ctx), 'auth.v2.keyring');
}

function keytarPath(ctx) {
  const override = ctx && ctx.env && ctx.env.TABDESK_KEYTAR_NODE;
  if (typeof override === 'string' && override.trim()) {
    return kit.expandHome(ctx.homeDir, override);
  }
  return path.join(homeDir(ctx), 'bin', 'keytar.node');
}

function readKeyringRaw(ctx) {
  const raw = kit.readText(keyringFile(ctx));
  return raw && raw.trim() ? raw.trim() : null;
}

function decryptKeyring(keyB64, rawText) {
  let keyBuf;
  try {
    keyBuf = Buffer.from(keyB64, 'base64');
  } catch (_) {
    return null;
  }
  if (!keyBuf || keyBuf.length !== 32) return null;

  const parts = String(rawText || '')
    .trim()
    .split(':');
  if (parts.length < 3) return null;
  const [ivB64, authTagB64, ...rest] = parts;
  const cipherB64 = rest.join(':');
  if (!ivB64 || !authTagB64 || !cipherB64) return null;

  let iv;
  let authTag;
  let ciphertext;
  try {
    iv = Buffer.from(ivB64, 'base64');
    authTag = Buffer.from(authTagB64, 'base64');
    ciphertext = Buffer.from(cipherB64, 'base64');
  } catch (_) {
    return null;
  }
  if (!iv.length || !authTag.length || !ciphertext.length) return null;

  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', keyBuf, iv);
    decipher.setAuthTag(authTag);
    const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    const parsed = JSON.parse(plain.toString('utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch (_) {
    return null;
  }
}

function decodeJwtExp(token) {
  if (typeof token !== 'string' || !token) return null;
  const parts = token.split('.');
  if (parts.length < 2) return null;
  try {
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    const exp = payload && payload.exp;
    return typeof exp === 'number' && Number.isFinite(exp) ? exp : null;
  } catch (_) {
    try {
      const payload = JSON.parse(Buffer.from(parts[1], 'base64').toString('utf8'));
      const exp = payload && payload.exp;
      return typeof exp === 'number' && Number.isFinite(exp) ? exp : null;
    } catch (__) {
      return null;
    }
  }
}

async function resolveDroidToken(ctx) {
  const raw = readKeyringRaw(ctx);
  if (!raw) {
    tokenCaches.delete(ctx);
    return null;
  }
  const fileSig = quotaKit.fingerprintOf(raw);
  const nowS = Math.floor(kit.nowOf(ctx.clock) / 1000);
  const cached = tokenCaches.get(ctx);
  if (cached && cached.fileSig === fileSig && cached.exp && cached.exp > nowS + JWT_SKEW_S) {
    return cached.token;
  }

  const keyRes = await ctx.readKeyring({
    service: KEYTAR_SERVICE,
    account: KEYTAR_ACCOUNT,
    keytarPath: keytarPath(ctx),
  });
  if (!keyRes || !keyRes.ok || !keyRes.secret) {
    tokenCaches.delete(ctx);
    return null;
  }

  const creds = decryptKeyring(keyRes.secret, raw);
  const token = creds && typeof creds.access_token === 'string' ? creds.access_token : null;
  if (!token) {
    tokenCaches.delete(ctx);
    return null;
  }

  const exp = decodeJwtExp(token);
  tokenCaches.set(ctx, { token, exp: exp || nowS + 900, fileSig });
  return token;
}

function mapDroidWindow(raw, nowMs) {
  if (!raw || typeof raw !== 'object') return null;
  const pct = quotaKit.toPct(raw.usedPercent);
  if (pct === null) return null;

  let resetsAt = quotaKit.toReset(raw.windowEnd);
  if (
    resetsAt === null &&
    typeof raw.secondsRemaining === 'number' &&
    Number.isFinite(raw.secondsRemaining)
  ) {
    resetsAt = nowMs + raw.secondsRemaining * 1000;
  }
  if (resetsAt !== null && resetsAt < nowMs) return null;

  return { pct, resetsAt, severity: null, label: null };
}

function normalizeDroidQuota(body, nowMs) {
  if (!body || typeof body !== 'object') return null;
  const standard = (body.limits && body.limits.standard) || {};
  const windows = {};

  const session = mapDroidWindow(standard.fiveHour, nowMs);
  if (session) windows.session = session;
  const week = mapDroidWindow(standard.weekly, nowMs);
  if (week) windows.week = week;

  const cents = body.extraUsageBalanceCents;
  if (typeof cents === 'number' && Number.isFinite(cents) && cents >= 0) {
    windows.credits = { balance: cents / 100, currency: 'USD' };
  }

  return Object.keys(windows).length > 0 ? windows : null;
}

async function fetchDroidQuota(ctx) {
  const token = await resolveDroidToken(ctx);
  if (!token) return { ok: false, reason: 'keyring-locked' };

  const apiBase = ((ctx.env && ctx.env.FACTORY_API_BASE_URL) || FACTORY_API_DEFAULT).replace(
    /\/+$/,
    '',
  );
  const res = await quotaKit.safeFetchJson(ctx, `${apiBase}/api/billing/limits`, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/json',
    },
    timeout: 15000,
  });
  if (!res.ok) return { ok: false, reason: res.reason };
  const windows = normalizeDroidQuota(res.data, kit.nowOf(ctx.clock));
  if (!windows) return { ok: false, reason: 'shape' };
  return { ok: true, ...windows };
}

async function parseDroidUsageFile(file, fallbackMs) {
  const days = {};
  let firstLineChecked = false;
  let isSubagent = false;
  let msgs = 0;
  let sessionDay = null;

  await quotaKit.streamJsonLines(file, (line) => {
    if (isSubagent || !line.startsWith('{')) return;
    let rec;
    try {
      rec = JSON.parse(line);
    } catch (_) {
      return;
    }
    if (!firstLineChecked) {
      firstLineChecked = true;
      if (rec && rec.callingSessionId != null) {
        isSubagent = true;
        return;
      }
    }
    if (!rec || rec.type !== 'message' || !rec.message) return;
    const ts = quotaKit.normalizeTimestampMs(rec.timestamp || rec.createdAt, fallbackMs);
    const dayKey = quotaKit.localDay(ts);
    if (!dayKey) return;
    if (!sessionDay) sessionDay = dayKey;

    const u = rec.message.usage || rec.usage;
    let tokens = 0;
    if (u && typeof u === 'object') {
      tokens =
        (Number(u.input_tokens) || 0) +
        (Number(u.output_tokens) || 0) +
        (Number(u.cache_creation_input_tokens) || 0) +
        (Number(u.cache_read_input_tokens) || 0);
    }
    if (rec.message.role === 'assistant' || tokens > 0) {
      msgs += 1;
      quotaKit.addDayBucket(days, dayKey, Math.max(0, tokens), 1, 0);
    }
  });

  if (isSubagent) return {};
  if (sessionDay && (msgs > 0 || Object.keys(days).length > 0)) {
    quotaKit.addDayBucket(days, sessionDay, 0, 0, 1);
  }
  return days;
}

async function collectDroidLocalUsage(ctx, fileCache) {
  const sessionsDir = path.join(homeDir(ctx), 'sessions');
  const files = quotaKit.walkFiles(sessionsDir, (_full, name) => name.endsWith('.jsonl'));
  const combined = {};
  const fallbackMs = kit.nowOf(ctx.clock);

  for (const file of files) {
    let st;
    try {
      st = fs.statSync(file);
    } catch (_) {
      continue;
    }
    const days = await fileCache.read(file, st, () =>
      parseDroidUsageFile(file, st.mtimeMs || fallbackMs),
    );
    quotaKit.mergeDayMaps(combined, days);
  }
  return combined;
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
    const file = path.join(base, 'sessions', kit.slugify(entry.cwd), `${id}.jsonl`);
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
    const file = path.join(base, kit.slugify(spelling), `${sessionId}.jsonl`);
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

function droidIsSafeInventorySelector(selector) {
  return /^(?:@[A-Za-z0-9_.-]+\/)?[A-Za-z0-9][A-Za-z0-9._-]*(?:@[A-Za-z0-9][A-Za-z0-9._-]*(?:@(?:v?\d+(?:\.\d+){0,2}|[a-fA-F0-9]{8}))?)?$/.test(
    selector,
  );
}

function droidNameFromSelector(selector) {
  if (selector.startsWith('@')) {
    const slash = selector.indexOf('/');
    const marketplace = selector.indexOf('@', slash + 1);
    return selector.slice(0, marketplace < 0 ? selector.length : marketplace);
  }
  return selector.split('@')[0];
}

function parseDroidTextList(text) {
  const rows = [];
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.trim().replace(/^[-*]\s*/, '');
    if (
      !line ||
      /^(no plugins|plugins?:?|name\s+version|[-=─]+|installed plugins?)/i.test(line) ||
      /^(description|skills?|agents?|rules?|mcp|hooks?|marketplace|path|version)\s*:/i.test(line)
    )
      continue;
    const match = line.match(/^([^\s|]+)(.*)$/);
    if (!match || !/^[A-Za-z0-9][A-Za-z0-9._@/-]{0,255}$/.test(match[1])) continue;
    const status = match[2].toLowerCase();
    rows.push({
      pluginId: match[1],
      name: match[1].split('@')[0],
      enabled: /\b(enabled|active)\b/.test(status)
        ? true
        : /\b(disabled|inactive)\b/.test(status)
          ? false
          : null,
      installed: true,
    });
  }
  return rows;
}

function readDroidSettings(ctx, helpers, scope) {
  const directory = scope === 'global' ? homeDir(ctx) : path.join(helpers.project, '.factory');
  const baseFile = path.join(directory, 'settings.json');
  const localFile = path.join(directory, 'settings.local.json');
  let valid = true;
  const read = (file) => {
    try {
      return helpers.readJson(file);
    } catch (error) {
      helpers.warn(`Droid plugin settings could not be read at ${file}: ${error.message}`);
      valid = false;
      return {};
    }
  };
  const base = read(baseFile);
  const local = read(localFile);
  const values = Object.create(null);
  const localValues = Object.create(null);
  for (const [file, config, destination] of [
    [baseFile, base, values],
    [localFile, local, localValues],
  ]) {
    const entries = config.enabledPlugins;
    if (entries === undefined) continue;
    if (!entries || typeof entries !== 'object' || Array.isArray(entries)) {
      helpers.warn(
        `Droid plugin settings are invalid at ${file}: enabledPlugins must be an object`,
      );
      valid = false;
      continue;
    }
    for (const [selector, enabled] of Object.entries(entries)) {
      if (typeof enabled !== 'boolean') {
        helpers.warn(`Droid plugin settings are invalid at ${file}: ${selector} must be a boolean`);
        valid = false;
      } else destination[selector] = enabled;
    }
  }
  Object.assign(values, localValues);
  return { baseFile, localFile, baseValues: values, localValues, valid };
}

function droidPluginState(helpers, scope, selector, record, user, projectSettings) {
  if (scope === 'global' && projectSettings && !projectSettings.valid)
    return {
      enabled: null,
      toggle: false,
      reason: 'Project Droid plugin settings are invalid; repair them before changing this plugin.',
    };
  if (scope === 'global' && projectSettings && Object.hasOwn(projectSettings.baseValues, selector))
    return {
      enabled: projectSettings.baseValues[selector],
      toggle: false,
      reason: 'A project Droid setting overrides this user plugin.',
    };
  if (scope === 'global') {
    if (!user.valid)
      return {
        enabled: null,
        toggle: false,
        reason: 'Droid plugin settings are invalid; repair them before changing this plugin.',
      };
    const enabled = Object.hasOwn(user.baseValues, selector)
      ? user.baseValues[selector]
      : (helpers.stateFor(record) ?? true);
    return { enabled, toggle: true };
  }
  if (!projectSettings.valid)
    return {
      enabled: null,
      toggle: false,
      reason: 'Project Droid plugin settings are invalid; repair them before changing this plugin.',
    };
  if (Object.hasOwn(projectSettings.baseValues, selector))
    return { enabled: projectSettings.baseValues[selector], toggle: true };
  if (!user.valid)
    return {
      enabled: null,
      toggle: false,
      reason: 'User Droid plugin settings are invalid; repair them before changing this plugin.',
    };
  if (Object.hasOwn(user.baseValues, selector))
    return { enabled: user.baseValues[selector], toggle: true };
  return { enabled: helpers.stateFor(record) ?? true, toggle: true };
}

const DROID_UP_TO_DATE_RE =
  /\b(?:already on (?:the )?latest|up[- ]to[- ]date|no update available)\b/i;
const DROID_UPDATE_AVAIL_RE = /\b(?:update available|new version available|newer version)\b/i;
const DROID_ARROW_VER_RE = /->\s*v?(\d+\.\d+(?:\.\d+)*(?:-[0-9A-Za-z.-]+)?)/;

function parseDroidCheckOutput(text) {
  const clean = String(text || '').trim();
  if (!clean) return null;
  if (DROID_UP_TO_DATE_RE.test(clean)) {
    return { ok: true, latest: kit.normalizeVersion(clean), available: false };
  }
  if (DROID_UPDATE_AVAIL_RE.test(clean)) {
    const arrow = DROID_ARROW_VER_RE.exec(clean);
    const latest = arrow ? arrow[1] : kit.normalizeVersion(clean);
    return { ok: true, latest, available: true };
  }
  return null;
}

async function checkDroidUpdate(ctx) {
  const res = await ctx.execCli('droid', ['update', '--check'], { timeout: 15000 });
  const combined = [res && res.stdout, res && res.stderr].filter(Boolean).join('\n').trim();
  const parsed = parseDroidCheckOutput(combined);
  if (parsed) return parsed;
  if (!res || !res.ok) {
    const detail = (
      (res && (res.stderr || res.stdout || (res.error && res.error.message))) ||
      ''
    ).trim();
    return { ok: false, error: detail || 'droid update check failed' };
  }
  const latest = kit.normalizeVersion(combined);
  if (!latest) return { ok: false, error: 'Could not parse droid update check output' };
  return { ok: true, latest };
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
  updates: {
    versionArgs: ['--version'],
    check: checkDroidUpdate,
    upgrade: kit.staticUpgrade('droid', ['update']),
  },
  sessions: {
    list: listDroidSessions,
    readTranscript: readDroidTranscript,
    extractFileLinks: extractDroidFileLinks,
  },
  quota: {
    fingerprint: (ctx) => quotaKit.fingerprintOf(readKeyringRaw(ctx)),
    fetch: fetchDroidQuota,
  },
  localUsage: {
    collect: collectDroidLocalUsage,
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
  extensions: {
    envVars: [],
    skills: {
      globalRoot: (ctx) => path.join(homeDir(ctx), 'skills'),
      projectRoot: (_ctx, projectPath) => path.join(projectPath, '.factory', 'skills'),
      sharedScopes: ['global', 'project'],
      sharedLinkScopes: [],
      extraRoots(ctx, { projectAncestors = [] } = {}) {
        const roots = [
          {
            path: path.join(path.resolve(ctx.homeDir), '.agent', 'skills'),
            scope: 'global',
            source: 'droid',
          },
        ];
        for (const base of projectAncestors) {
          roots.push({
            path: path.join(base, '.agent', 'skills'),
            scope: 'project',
            source: 'antigravity',
          });
        }
        return roots;
      },
      nativeToggle: true,
      toggleDriver: 'config',
      matchByName: true,
      configFiles(ctx, ancestors = []) {
        const files = [settingsFile(ctx)];
        for (const base of ancestors) {
          files.push(
            path.join(base, '.factory', 'settings.json'),
            path.join(base, '.factory', 'settings.local.json'),
          );
        }
        return files;
      },
      writeTarget(ctx, projectPath, { projectAncestors = [], readConfig } = {}) {
        if (!projectPath) return settingsFile(ctx);
        for (let index = projectAncestors.length - 1; index >= 0; index -= 1) {
          const file = path.join(projectAncestors[index], '.factory', 'settings.local.json');
          const config = typeof readConfig === 'function' ? readConfig(file) : kit.readJson(file);
          if (Array.isArray(config && config.disabledSkills)) return file;
        }
        return path.join(projectPath, '.factory', 'settings.json');
      },
      readSkillEnabled(config, name) {
        if (config && Array.isArray(config.disabledSkills)) {
          return !config.disabledSkills.includes(name);
        }
        return undefined;
      },
      applySkillEnabled(config, name, enabled) {
        if (config.disabledSkills !== undefined && !Array.isArray(config.disabledSkills)) {
          throw new Error('Invalid Droid disabledSkills setting');
        }
        const disabled = new Set(config.disabledSkills || []);
        if (enabled) disabled.delete(name);
        else disabled.add(name);
        config.disabledSkills = [...disabled];
        return config;
      },
    },
    plugins: {
      driver: 'cli',
      scopes: ['global', 'project'],
      installScopes: ['global', 'project'],
      requiresTrust: false,
      toggleSupported: true,
      installableWithoutCatalogue: true,
      previewArgs: null,
      manifestFiles: ['.factory-plugin/plugin.json', '.claude-plugin/plugin.json', 'plugin.json'],
      roots: (ctx, scope, projectPath) =>
        scope === 'global'
          ? [path.join(homeDir(ctx), 'plugins')]
          : projectPath
            ? [path.join(projectPath, '.factory', 'plugins')]
            : [],
      isSafeInventorySelector: droidIsSafeInventorySelector,
      nameFromSelector: droidNameFromSelector,
      async list(ctx, helpers, scope) {
        const nativeScope = scope === 'global' ? 'user' : 'project';
        const output = await helpers.run(
          ['plugin', 'list', '--scope', nativeScope],
          helpers.cwdFor(scope),
        );
        const text = String(output.stdout || '').trim();
        if (/^no plugins installed/i.test(text)) return [];
        let records;
        try {
          records = helpers.selectedRecords(helpers.parseJson(text, 'Droid'));
        } catch (_) {
          records = parseDroidTextList(text);
        }
        const user = readDroidSettings(ctx, helpers, 'global');
        const projectSettings = helpers.project ? readDroidSettings(ctx, helpers, 'project') : null;
        return records
          .map((record) => {
            if (record.installed === false || record.isInstalled === false) return null;
            const selector = helpers.selectorFor(record);
            const status = droidPluginState(
              helpers,
              scope,
              selector,
              record,
              user,
              projectSettings,
            );
            return helpers.makeRow(scope, nativeScope, record, {
              selector,
              enabled: status.enabled,
              toggle: status.toggle,
              toggleReason: status.reason,
              removable: true,
            });
          })
          .filter(Boolean);
      },
      async install(_ctx, helpers, { scope, selector }) {
        await helpers.run(
          ['plugin', 'install', selector, '--scope', scope === 'global' ? 'user' : 'project'],
          helpers.cwdFor(scope),
        );
      },
      async remove(_ctx, helpers, { row, scope }) {
        await helpers.run(
          ['plugin', 'uninstall', row.selector, '--scope', row.nativeScope],
          helpers.cwdFor(scope),
        );
      },
      async setEnabled(ctx, helpers, { row, scope, enabled }) {
        const runtimeStatus = row.agents.find((entry) => entry.id === 'droid');
        if (!runtimeStatus?.toggle) {
          throw new Error(
            runtimeStatus?.reason || 'This plugin has no supported toggle in the current scope',
          );
        }
        const settings = readDroidSettings(ctx, helpers, scope);
        if (!settings.valid) {
          throw new Error(
            'Droid plugin settings are invalid; repair them before changing this plugin',
          );
        }
        const file = Object.hasOwn(settings.localValues, row.selector)
          ? settings.localFile
          : settings.baseFile;
        helpers.updateJson(file, (config) => {
          if (
            config.enabledPlugins !== undefined &&
            (!config.enabledPlugins ||
              typeof config.enabledPlugins !== 'object' ||
              Array.isArray(config.enabledPlugins))
          ) {
            throw new Error('Droid enabledPlugins must be an object; no change was made');
          }
          if (!config.enabledPlugins) config.enabledPlugins = {};
          config.enabledPlugins[row.selector] = enabled;
          return config;
        });
      },
    },
  },
};
