const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const kit = require('../kit');
const quotaKit = require('../quota-kit');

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
    },
  },
};
