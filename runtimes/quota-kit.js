const { spawn } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const readline = require('readline');

const KEYTAR_TIMEOUT_MS = 10000;
const DAY_MS = 86400000;

function toPct(raw) {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return null;
  return Math.max(0, Math.min(100, raw));
}

function toReset(raw) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) return null;
    return raw > 1e12 ? raw : raw * 1000;
  }
  const ms = Date.parse(String(raw));
  return Number.isFinite(ms) ? ms : null;
}

function toInt(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? Math.trunc(value) : null;
  if (typeof value === 'string' && value.trim()) {
    const n = Number(value);
    return Number.isFinite(n) ? Math.trunc(n) : null;
  }
  return null;
}

function fingerprintOf(secret) {
  if (typeof secret !== 'string' || !secret) return null;
  return crypto.createHash('sha256').update(secret).digest('hex').slice(0, 16);
}

async function safeFetchJson(ctx, url, opts = {}) {
  try {
    const res = await ctx.fetchJson(url, opts);
    if (!res || typeof res !== 'object') {
      return { ok: false, status: 0, reason: 'network', data: null };
    }
    if (res.error) {
      const reason = res.error.name === 'AbortError' ? 'timeout' : 'network';
      return { ok: false, status: res.status || 0, reason, data: null };
    }
    const status = Number(res.status) || 0;
    if (status === 401 || status === 403) {
      return { ok: false, status, reason: 'auth', data: res.data ?? null };
    }
    if (!res.ok) {
      return {
        ok: false,
        status,
        reason: status > 0 ? `http:${status}` : 'network',
        data: res.data ?? null,
      };
    }
    return { ok: true, status, reason: null, data: res.data ?? null };
  } catch (err) {
    const reason = err && err.name === 'AbortError' ? 'timeout' : 'network';
    return { ok: false, status: 0, reason, data: null };
  }
}

function defaultSystemKeyring(envProvider, homeDir) {
  return function readSystemKeyring({ service, account, keytarPath } = {}) {
    return new Promise((resolve) => {
      const env = envProvider ? envProvider() : process.env;
      const nodeBin = (env && env.TABDESK_NODE_BIN) || '/usr/bin/node';
      const resolvedKeytar =
        keytarPath ||
        (env && env.TABDESK_KEYTAR_NODE) ||
        path.join(path.resolve(homeDir), '.factory', 'bin', 'keytar.node');

      try {
        if (!fs.existsSync(resolvedKeytar)) {
          resolve({ ok: false, reason: 'keyring-locked', secret: null });
          return;
        }
      } catch (_) {
        resolve({ ok: false, reason: 'keyring-locked', secret: null });
        return;
      }

      let child;
      try {
        const script = [
          `const keytar = require(${JSON.stringify(resolvedKeytar)});`,
          `Promise.resolve(keytar.getPassword(${JSON.stringify(service)}, ${JSON.stringify(account)}))`,
          '  .then((key) => { process.stdout.write(key || ""); process.exit(0); })',
          '  .catch(() => process.exit(1));',
        ].join('\n');
        child = spawn(nodeBin, ['-e', script], { stdio: ['ignore', 'pipe', 'ignore'] });
      } catch (_) {
        resolve({ ok: false, reason: 'keyring-locked', secret: null });
        return;
      }

      let stdout = '';
      let settled = false;
      const done = (result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(result);
      };

      child.stdout.on('data', (chunk) => {
        stdout += chunk;
      });
      child.on('error', () => done({ ok: false, reason: 'keyring-locked', secret: null }));
      child.on('close', (code) => {
        const secret = stdout.trim();
        if (code !== 0 || !secret) {
          done({ ok: false, reason: 'keyring-locked', secret: null });
          return;
        }
        done({ ok: true, reason: null, secret });
      });

      const timer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch (_) {
          /* already exited */
        }
        done({ ok: false, reason: 'keyring-locked', secret: null });
      }, KEYTAR_TIMEOUT_MS);
    });
  };
}

function wrapReadKeyring(portReadKeyring, envProvider, homeDir) {
  if (typeof portReadKeyring !== 'function') {
    return defaultSystemKeyring(envProvider, homeDir);
  }
  return async function normalizedReadKeyring(query) {
    try {
      const res = await portReadKeyring(query);
      if (typeof res === 'string' && res.trim()) {
        return { ok: true, reason: null, secret: res.trim() };
      }
      if (res && typeof res === 'object') {
        const secret =
          typeof res.secret === 'string' && res.secret.trim() ? res.secret.trim() : null;
        if (res.ok && secret) return { ok: true, reason: null, secret };
        return { ok: false, reason: res.reason || 'keyring-locked', secret: null };
      }
      return { ok: false, reason: 'keyring-locked', secret: null };
    } catch (_) {
      return { ok: false, reason: 'keyring-locked', secret: null };
    }
  };
}

function writeJsonAtomic(filePath, data, { dirMode = 0o700, fileMode = 0o600 } = {}) {
  const dir = path.dirname(filePath);
  try {
    fs.mkdirSync(dir, { recursive: true, mode: dirMode });
  } catch (_) {
    /* already exists */
  }
  const suffix = `${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  const tmp = `${filePath}.${suffix}`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: fileMode });
    fs.renameSync(tmp, filePath);
    return true;
  } catch (_) {
    try {
      fs.unlinkSync(tmp);
    } catch (_) {
      /* cleaned up */
    }
    return false;
  }
}

function localDay(ts) {
  const d = new Date(ts);
  if (!Number.isFinite(d.getTime())) return null;
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function normalizeTimestampMs(raw, fallbackMs) {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return raw > 1e12 ? raw : raw * 1000;
  }
  if (typeof raw === 'string' && raw.trim()) {
    const num = Number(raw);
    if (Number.isFinite(num) && num > 0) {
      return num > 1e12 ? num : num * 1000;
    }
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return fallbackMs;
}

function walkFiles(dir, predicate, out = []) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (_) {
    return out;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, predicate, out);
    else if (entry.isFile() && predicate(full, entry.name)) out.push(full);
  }
  return out;
}

async function streamJsonLines(file, onLine) {
  let rl;
  try {
    rl = readline.createInterface({ input: fs.createReadStream(file), crlfDelay: Infinity });
  } catch (_) {
    return;
  }
  try {
    for await (const line of rl) {
      await onLine(line);
    }
  } catch (_) {
    /* file vanished or unreadable mid-stream */
  }
}

function addDayBucket(daysObj, dayKey, tokens = 0, msgs = 0, sessions = 0) {
  if (!dayKey) return;
  const bucket = daysObj[dayKey] || (daysObj[dayKey] = { tokens: 0, msgs: 0, sessions: 0 });
  bucket.tokens += tokens;
  bucket.msgs += msgs;
  bucket.sessions += sessions;
}

function mergeDayMaps(target, source) {
  if (!source || typeof source !== 'object') return;
  for (const [dayKey, entry] of Object.entries(source)) {
    if (!entry || typeof entry !== 'object') continue;
    addDayBucket(
      target,
      dayKey,
      Number(entry.tokens) || 0,
      Number(entry.msgs) || 0,
      Number(entry.sessions) || 0,
    );
  }
}

function summarizeDayMap(dayMap, nowMs) {
  const todayKey = localDay(nowMs);
  const todayBucket = (todayKey && dayMap[todayKey]) || { tokens: 0, msgs: 0, sessions: 0 };
  let totalTokens = 0;
  let totalMsgs = 0;
  let totalSessions = 0;
  let weekTokens = 0;
  let weekMsgs = 0;
  const activeDays = new Set();

  for (const [dayKey, bucket] of Object.entries(dayMap)) {
    const tokens = Number(bucket.tokens) || 0;
    const msgs = Number(bucket.msgs) || 0;
    const sessions = Number(bucket.sessions) || 0;
    if (tokens <= 0 && msgs <= 0 && sessions <= 0) continue;
    activeDays.add(dayKey);
    totalTokens += tokens;
    totalMsgs += msgs;
    totalSessions += sessions;
    const age = nowMs - new Date(`${dayKey}T00:00:00`).getTime();
    if (age >= 0 && age < 7 * DAY_MS) {
      weekTokens += tokens;
      weekMsgs += msgs;
    }
  }

  return {
    today: { tokens: todayBucket.tokens || 0, msgs: todayBucket.msgs || 0 },
    week: { tokens: weekTokens, msgs: weekMsgs },
    total: {
      tokens: totalTokens,
      msgs: totalMsgs,
      sessions: totalSessions,
      days: activeDays.size,
    },
  };
}

function aggregateUsage(runtimeDayMaps, labelsById, nowMs) {
  const combinedDays = {};
  const byRuntime = {};

  for (const [runtimeId, dayMap] of Object.entries(runtimeDayMaps || {})) {
    mergeDayMaps(combinedDays, dayMap);
    const summary = summarizeDayMap(dayMap || {}, nowMs);
    if (summary.total.tokens > 0 || summary.total.msgs > 0 || summary.total.sessions > 0) {
      byRuntime[runtimeId] = {
        label: (labelsById && labelsById[runtimeId]) || runtimeId,
        tokens: summary.total.tokens,
        msgs: summary.total.msgs,
        sessions: summary.total.sessions,
        days: summary.total.days,
        today: summary.today,
        week: summary.week,
      };
    }
  }

  const combined = summarizeDayMap(combinedDays, nowMs);
  const sortedKeys = Object.keys(combinedDays).sort();
  let peakDay = 0;
  for (const bucket of Object.values(combinedDays)) {
    peakDay = Math.max(peakDay, Number(bucket.tokens) || 0);
  }

  let peakWeek = 0;
  for (let i = 0; i < sortedKeys.length; i += 1) {
    const end = new Date(`${sortedKeys[i]}T00:00:00`).getTime();
    let sum = 0;
    for (let j = i; j >= 0; j -= 1) {
      const start = new Date(`${sortedKeys[j]}T00:00:00`).getTime();
      if (end - start >= 7 * DAY_MS) break;
      sum += Number(combinedDays[sortedKeys[j]].tokens) || 0;
    }
    peakWeek = Math.max(peakWeek, sum);
  }

  return {
    today: combined.today,
    week: combined.week,
    total: combined.total,
    peakDay,
    peakWeek: peakWeek || combined.week.tokens,
    byRuntime,
  };
}

module.exports = {
  DAY_MS,
  toPct,
  toReset,
  toInt,
  fingerprintOf,
  safeFetchJson,
  wrapReadKeyring,
  writeJsonAtomic,
  localDay,
  normalizeTimestampMs,
  walkFiles,
  streamJsonLines,
  addDayBucket,
  mergeDayMaps,
  aggregateUsage,
};
