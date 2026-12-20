const { execFile, spawn } = require('child_process');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');

const SAFE_ID = /^[A-Za-z0-9._/[\]-]+$/;
const SAFE_SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const SAFE_TMUX_SESSION = /^td-[A-Za-z0-9_-]+$/;
const SAFE_ENV_KEY = /^[A-Z_][A-Z0-9_]*$/;
const SAFE_LEVEL = /^[a-z]+$/;

const DEFAULT_CHOICE = Object.freeze({ id: 'default', label: 'Default', hint: null });
const DEFAULT_MODEL_CHOICE = Object.freeze({
  id: 'default',
  label: 'Default',
  hint: 'model.hint.default',
});

function optionChoice(id, label = id, hint = null) {
  return { id, label, hint };
}

function nowOf(clock) {
  if (typeof clock === 'function') return clock();
  if (clock && typeof clock.now === 'function') return clock.now();
  return Date.now();
}

function expandHome(homeDir, rawPath) {
  if (typeof rawPath !== 'string') return '';
  const trimmed = rawPath.trim();
  if (!trimmed) return '';
  if (trimmed === '~') return path.resolve(homeDir);
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.join(path.resolve(homeDir), trimmed.slice(2));
  }
  return path.resolve(trimmed);
}

function resolveEnvDir(ctx, envKey, ...defaultSegments) {
  const value = ctx && ctx.env ? ctx.env[envKey] : null;
  if (typeof value === 'string' && value.trim()) {
    return expandHome(ctx.homeDir, value);
  }
  return path.join(path.resolve(ctx.homeDir), ...defaultSegments);
}

const SEMVER_BANNER_RE = /\bv?(\d+\.\d+(?:\.\d+)*(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)\b/;

function resolveBin(bin, envPath) {
  if (!bin) return null;
  const dirs = String(envPath || '')
    .split(path.delimiter)
    .filter(Boolean);
  for (const dir of dirs) {
    const candidate = path.join(dir, bin);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch (_) {
      /* check next dir */
    }
  }
  return null;
}

function onPath(bin, envPath) {
  return resolveBin(bin, envPath) !== null;
}

function realpathSafe(file) {
  if (!file) return null;
  try {
    return fs.realpathSync(file);
  } catch (_) {
    return file;
  }
}

function normalizeVersion(raw) {
  if (raw == null) return null;
  const match = SEMVER_BANNER_RE.exec(String(raw));
  return match ? match[1] : null;
}

function splitSemverParts(v) {
  const normalized = normalizeVersion(v);
  if (!normalized) return { core: [0], pre: [] };
  const withoutBuild = normalized.split('+')[0];
  const dashIdx = withoutBuild.indexOf('-');
  const coreStr = dashIdx === -1 ? withoutBuild : withoutBuild.slice(0, dashIdx);
  const preStr = dashIdx === -1 ? '' : withoutBuild.slice(dashIdx + 1);
  return {
    core: coreStr.split('.').map((n) => parseInt(n, 10) || 0),
    pre: preStr ? preStr.split('.').filter(Boolean) : [],
  };
}

function parseVersion(v) {
  return String(v || '')
    .replace(/^v/, '')
    .split('+')[0]
    .split('-')[0]
    .split('.')
    .map((n) => parseInt(n, 10) || 0);
}

function comparePrerelease(a, b) {
  if (!a.length && !b.length) return 0;
  if (!a.length) return 1;
  if (!b.length) return -1;
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i++) {
    if (i >= a.length) return -1;
    if (i >= b.length) return 1;
    const ai = a[i];
    const bi = b[i];
    if (ai === bi) continue;
    const aNum = /^\d+$/.test(ai);
    const bNum = /^\d+$/.test(bi);
    if (aNum && bNum) return parseInt(ai, 10) - parseInt(bi, 10);
    if (aNum !== bNum) return aNum ? -1 : 1;
    return ai < bi ? -1 : 1;
  }
  return 0;
}

function compareVersions(candidate, baseline) {
  const a = splitSemverParts(candidate);
  const b = splitSemverParts(baseline);
  const len = Math.max(a.core.length, b.core.length);
  for (let i = 0; i < len; i++) {
    const diff = (a.core[i] || 0) - (b.core[i] || 0);
    if (diff) return diff > 0 ? 1 : -1;
  }
  return comparePrerelease(a.pre, b.pre);
}

function isNewer(candidate, baseline) {
  return compareVersions(candidate, baseline) > 0;
}

function npmLatestCheck(pkgName) {
  const url = `https://registry.npmjs.org/${pkgName}/latest`;
  return async (ctx) => {
    const res = await ctx.fetchJson(url);
    if (!res || !res.ok) {
      return {
        ok: false,
        error: (res && res.error && res.error.message) || `HTTP ${res && res.status}`,
      };
    }
    const latest = normalizeVersion(res.data && res.data.version);
    if (!latest) return { ok: false, error: 'Missing version in npm response' };
    return { ok: true, latest };
  };
}

function githubReleaseLatestCheck(repo) {
  const url = `https://api.github.com/repos/${repo}/releases/latest`;
  return async (ctx) => {
    const res = await ctx.fetchJson(url, {
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': 'TabDesk',
      },
    });
    if (!res || !res.ok) {
      return {
        ok: false,
        error: (res && res.error && res.error.message) || `HTTP ${res && res.status}`,
      };
    }
    const latest = normalizeVersion(res.data && (res.data.tag_name || res.data.name));
    if (!latest) return { ok: false, error: 'Missing tag_name in GitHub release response' };
    return { ok: true, latest };
  };
}

function pypiLatestCheck(pkgName) {
  const url = `https://pypi.org/pypi/${pkgName}/json`;
  return async (ctx) => {
    const res = await ctx.fetchJson(url);
    if (!res || !res.ok) {
      return {
        ok: false,
        error: (res && res.error && res.error.message) || `HTTP ${res && res.status}`,
      };
    }
    const latest = normalizeVersion(res.data && res.data.info && res.data.info.version);
    if (!latest) return { ok: false, error: 'Missing version in PyPI response' };
    return { ok: true, latest };
  };
}

function staticUpgrade(bin, args) {
  const list = Array.isArray(args) ? [...args] : [];
  const command = formatCommand([bin, ...list]);
  return () => ({
    ok: true,
    bin,
    args: [...list],
    command,
    upgradeCommand: command,
    installer: null,
    reason: null,
  });
}

function readText(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (_) {
    return null;
  }
}

function readJson(file) {
  const text = readText(file);
  if (text == null) return null;
  try {
    return JSON.parse(text);
  } catch (_) {
    return null;
  }
}

async function readAt(file, bytes, fromEnd) {
  let fh = null;
  try {
    fh = await fsp.open(file, 'r');
    const { size } = await fh.stat();
    const len = Math.min(bytes, size);
    const start = fromEnd ? Math.max(0, size - bytes) : 0;
    const buf = Buffer.alloc(len);
    const { bytesRead } = await fh.read(buf, 0, len, start);
    return buf.subarray(0, bytesRead).toString('utf8');
  } catch (_) {
    return '';
  } finally {
    if (fh) await fh.close().catch(() => {});
  }
}

const readHead = (file, bytes) => readAt(file, bytes, false);
const readTail = (file, bytes) => readAt(file, bytes, true);

function readTailSync(file, maxBytes) {
  let fd;
  try {
    const st = fs.statSync(file);
    fd = fs.openSync(file, 'r');
    const len = Math.min(st.size, maxBytes);
    const buf = Buffer.alloc(len);
    const bytesRead = fs.readSync(fd, buf, 0, len, st.size - len);
    return buf.subarray(0, bytesRead).toString('utf8');
  } catch (_) {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch (_) {
        /* closed */
      }
    }
  }
}

function scanChunksSync(
  file,
  { chunkSize = 32 * 1024, maxBytes = 512 * 1024, overlap = 64, onChunk },
) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(chunkSize);
    let pos = 0;
    let carry = '';
    while (pos < maxBytes) {
      const n = fs.readSync(fd, buf, 0, buf.length, pos);
      if (n <= 0) break;
      const text = carry + buf.toString('utf8', 0, n);
      const result = onChunk(text);
      if (result !== undefined) return result;
      carry = overlap > 0 ? text.slice(-overlap) : '';
      pos += n;
    }
    return undefined;
  } catch (_) {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch (_) {
        /* closed */
      }
    }
  }
}

function spellingsOf(cwd) {
  const out = [String(cwd)];
  try {
    const real = fs.realpathSync(cwd);
    if (real && !out.includes(real)) out.push(real);
  } catch (_) {
    /* keep literal spelling */
  }
  return out;
}

function sqlString(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

function parseJsonRows(stdout) {
  if (stdout == null) return null;
  const text = String(stdout).trim();
  if (!text) return [];
  try {
    const data = JSON.parse(text);
    return Array.isArray(data) ? data : null;
  } catch (_) {
    return null;
  }
}

async function sqliteQuery(ctx, sql, dbFile, fallbackCli = null) {
  if (!dbFile) return null;
  try {
    if (!fs.existsSync(dbFile)) return null;
  } catch (_) {
    return null;
  }

  const viaSqlite = await ctx.execCli('sqlite3', ['-readonly', '-json', dbFile, sql], {
    timeout: 8000,
    maxBuffer: 8 * 1024 * 1024,
  });
  const rows = viaSqlite.ok ? parseJsonRows(viaSqlite.stdout) : null;
  if (rows !== null) return rows;

  if (!fallbackCli) return null;
  const fallback = await ctx.execCli(fallbackCli.bin, fallbackCli.args, {
    timeout: fallbackCli.timeout || 15000,
    maxBuffer: 8 * 1024 * 1024,
  });
  return fallback.ok ? parseJsonRows(fallback.stdout) : null;
}

function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function tomlTopKey(text, key) {
  if (typeof text !== 'string') return null;
  const head = text.split(/^\s*\[/m)[0];
  const re = new RegExp(`^\\s*${escapeRegExp(key)}\\s*=\\s*"([^"]+)"`, 'm');
  const m = re.exec(head);
  return m ? m[1] : null;
}

function tomlTableKey(text, table, key) {
  if (typeof text !== 'string') return null;
  const headerRe = new RegExp(`^\\s*\\[${escapeRegExp(table)}\\]\\s*$`, 'm');
  const match = headerRe.exec(text);
  if (!match) return null;
  const block = text.slice(match.index + match[0].length).split(/^\s*\[/m)[0];
  const keyRe = new RegExp(`^\\s*${escapeRegExp(key)}\\s*=\\s*"([^"]+)"`, 'm');
  const m = keyRe.exec(block);
  return m ? m[1] : null;
}

function parseBulletModels(text, safeRe = SAFE_ID) {
  const out = [];
  for (const line of String(text || '').split('\n')) {
    const match = /^\s*[*-]\s+([^\s(]+)/.exec(line);
    if (match && safeRe.test(match[1]) && !out.includes(match[1])) {
      out.push(match[1]);
    }
  }
  return out;
}

function parseTsvModels(text, safeRe = SAFE_ID) {
  const out = [];
  const seen = new Set();
  for (const rawLine of String(text || '').split('\n')) {
    if (!rawLine.includes('\t')) continue;
    const parts = rawLine.split('\t');
    const id = parts[0].trim();
    if (!id || !safeRe.test(id) || seen.has(id)) continue;
    seen.add(id);
    const label = parts.slice(1).join('\t').trim() || id;
    out.push(optionChoice(id, label, null));
  }
  return out;
}

function createChoiceCache(ttlMs = 5 * 60 * 1000) {
  const entries = new Map();
  return {
    get(key, clock) {
      const hit = entries.get(key);
      if (!hit) return null;
      if (nowOf(clock) - hit.at >= ttlMs) return null;
      return hit.value;
    },
    set(key, value, clock) {
      entries.set(key, { at: nowOf(clock), value });
      return value;
    },
    clear() {
      entries.clear();
    },
  };
}

function createQuotaCache({ ttlMs = 60 * 1000, staleMs = 15 * 60 * 1000 } = {}) {
  const slots = new Map();

  function getSlot(runtimeId) {
    let slot = slots.get(runtimeId);
    if (!slot) {
      slot = { fingerprint: null, cache: null, lastGood: null, inFlight: null, gen: 0 };
      slots.set(runtimeId, slot);
    }
    return slot;
  }

  return {
    async fetch(runtimeId, fingerprint, fetcher, clock) {
      const slot = getSlot(runtimeId);
      const now = nowOf(clock);
      if (slot.fingerprint !== fingerprint) {
        slot.fingerprint = fingerprint;
        slot.cache = null;
        slot.lastGood = null;
        slot.inFlight = null;
        slot.gen += 1;
      }
      if (slot.cache && now - slot.cache.at < ttlMs) return slot.cache.value;
      if (slot.inFlight) return slot.inFlight;

      const gen = slot.gen;
      const promise = Promise.resolve()
        .then(() => fetcher())
        .then((res) => {
          if (slot.gen !== gen) return { ok: false, reason: 'account-changed' };
          const finishedAt = nowOf(clock);
          if (res && res.ok) {
            slot.cache = { at: finishedAt, value: res };
            slot.lastGood = { at: finishedAt, value: res };
            return res;
          }
          if (
            res &&
            res.reason !== 'auth' &&
            slot.lastGood &&
            finishedAt - slot.lastGood.at < staleMs
          ) {
            const stale = { ...slot.lastGood.value, stale: true };
            slot.cache = { at: finishedAt, value: stale };
            return stale;
          }
          slot.cache = { at: finishedAt, value: res || { ok: false, reason: 'error' } };
          return slot.cache.value;
        })
        .catch(() => {
          const finishedAt = nowOf(clock);
          if (slot.gen === gen && slot.lastGood && finishedAt - slot.lastGood.at < staleMs) {
            return { ...slot.lastGood.value, stale: true };
          }
          return { ok: false, reason: 'error' };
        })
        .finally(() => {
          if (slot.inFlight === promise) slot.inFlight = null;
        });

      slot.inFlight = promise;
      return promise;
    },
    clear() {
      slots.clear();
    },
  };
}

function shellQuote(arg) {
  const s = String(arg);
  if (/^[A-Za-z0-9_./:=+-]+$/.test(s)) return s;
  return `'${s.replace(/'/g, "'\\''")}'`;
}

function formatCommand(argv) {
  if (!Array.isArray(argv) || argv.length === 0) return null;
  return argv.map(shellQuote).join(' ');
}

function createDefaultExecCli(envOrProvider, defaultMaxBuffer = 4 * 1024 * 1024) {
  const getEnv =
    typeof envOrProvider === 'function' ? envOrProvider : () => envOrProvider || process.env;
  return function defaultExecCli(bin, args = [], opts = {}) {
    return new Promise((resolve) => {
      try {
        const child = execFile(
          bin,
          args,
          {
            timeout: opts.timeout || 8000,
            maxBuffer: opts.maxBuffer || defaultMaxBuffer,
            env: opts.env || getEnv(),
            cwd: opts.cwd,
          },
          (error, stdout, stderr) => {
            resolve({
              ok: !error,
              stdout: stdout == null ? '' : String(stdout),
              stderr: stderr == null ? '' : String(stderr),
              error: error || null,
            });
          },
        );
        child.on('error', (error) => {
          resolve({ ok: false, stdout: '', stderr: '', error });
        });
      } catch (error) {
        resolve({ ok: false, stdout: '', stderr: '', error });
      }
    });
  };
}

const DEFAULT_UPGRADE_TIMEOUT_MS = 180_000;
const UPGRADE_OUTPUT_TAIL_BYTES = 4096;

function sliceBufferTailUtf8(buf, maxBytes) {
  if (!buf || buf.length === 0) return '';
  if (buf.length <= maxBytes) return buf.toString('utf8');
  let start = buf.length - maxBytes;
  // Skip UTF-8 continuation bytes (10xxxxxx) so we never split a multi-byte char.
  while (start < buf.length && (buf[start] & 0xc0) === 0x80) {
    start += 1;
  }
  return buf.subarray(start).toString('utf8');
}

function truncateOutputTail(text, maxBytes = UPGRADE_OUTPUT_TAIL_BYTES) {
  if (text == null || text === '') return '';
  const buf = Buffer.isBuffer(text) ? text : Buffer.from(String(text), 'utf8');
  return sliceBufferTailUtf8(buf, maxBytes);
}

function appendTailChunk(existing, chunk, maxBytes) {
  const part = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
  if (part.length >= maxBytes) return part.subarray(part.length - maxBytes);
  const combined = existing.length ? Buffer.concat([existing, part]) : part;
  if (combined.length <= maxBytes) return combined;
  return combined.subarray(combined.length - maxBytes);
}

function createDefaultExecUpgrade(
  envOrProvider,
  defaultTimeoutMs = DEFAULT_UPGRADE_TIMEOUT_MS,
  tailBytes = UPGRADE_OUTPUT_TAIL_BYTES,
) {
  const getEnv =
    typeof envOrProvider === 'function' ? envOrProvider : () => envOrProvider || process.env;
  return function defaultExecUpgrade(bin, args = [], opts = {}) {
    return new Promise((resolve) => {
      let settled = false;
      let timedOut = false;
      let tail = Buffer.alloc(0);
      let timer = null;
      let killTimer = null;
      const timeoutMs = opts.timeout || defaultTimeoutMs;
      const maxBytes = opts.tailBytes || tailBytes;

      const finish = (payload) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (killTimer) clearTimeout(killTimer);
        resolve(payload);
      };

      const env = {
        ...getEnv(),
        ...(opts.env || {}),
        CI: '1',
        NONINTERACTIVE: '1',
        TERM: 'dumb',
        NO_COLOR: '1',
        GIT_TERMINAL_PROMPT: '0',
      };

      let child;
      try {
        child = spawn(bin, args, {
          stdio: ['ignore', 'pipe', 'pipe'],
          env,
          cwd: opts.cwd,
        });
      } catch (error) {
        finish({
          ok: false,
          code: null,
          signal: null,
          timedOut: false,
          output: truncateOutputTail(error && error.message ? error.message : String(error), maxBytes),
          error,
        });
        return;
      }

      const onData = (chunk) => {
        tail = appendTailChunk(tail, chunk, maxBytes);
      };
      if (child.stdout) child.stdout.on('data', onData);
      if (child.stderr) child.stderr.on('data', onData);

      timer = setTimeout(() => {
        timedOut = true;
        try {
          child.kill('SIGTERM');
        } catch (_) {
          /* already exited */
        }
        killTimer = setTimeout(() => {
          try {
            child.kill('SIGKILL');
          } catch (_) {
            /* already exited */
          }
        }, 1500);
        if (typeof killTimer.unref === 'function') killTimer.unref();
      }, timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();

      child.on('error', (error) => {
        const output = sliceBufferTailUtf8(tail, maxBytes) || String((error && error.message) || error);
        finish({ ok: false, code: null, signal: null, timedOut, output, error });
      });

      child.on('close', (code, signal) => {
        const output = sliceBufferTailUtf8(tail, maxBytes);
        const ok = !timedOut && code === 0;
        const error = timedOut
          ? new Error(`Upgrade timed out after ${timeoutMs}ms`)
          : code === 0
            ? null
            : new Error(`Upgrade exited with code ${code}`);
        finish({
          ok,
          code: code == null ? null : code,
          signal: signal || null,
          timedOut,
          output,
          error,
        });
      });
    });
  };
}

function slugify(absPath) {
  return String(absPath).replace(/[^A-Za-z0-9]/g, '-');
}

module.exports = {
  SAFE_ID,
  SAFE_SESSION_ID,
  SAFE_TMUX_SESSION,
  SAFE_ENV_KEY,
  SAFE_LEVEL,
  DEFAULT_CHOICE,
  DEFAULT_MODEL_CHOICE,
  optionChoice,
  nowOf,
  expandHome,
  resolveEnvDir,
  resolveBin,
  realpathSafe,
  onPath,
  normalizeVersion,
  parseVersion,
  compareVersions,
  isNewer,
  npmLatestCheck,
  githubReleaseLatestCheck,
  pypiLatestCheck,
  staticUpgrade,
  readText,
  readJson,
  readHead,
  readTail,
  readTailSync,
  scanChunksSync,
  spellingsOf,
  sqlString,
  parseJsonRows,
  sqliteQuery,
  tomlTopKey,
  tomlTableKey,
  parseBulletModels,
  parseTsvModels,
  createChoiceCache,
  createQuotaCache,
  createDefaultExecCli,
  DEFAULT_UPGRADE_TIMEOUT_MS,
  UPGRADE_OUTPUT_TAIL_BYTES,
  truncateOutputTail,
  createDefaultExecUpgrade,
  shellQuote,
  formatCommand,
  slugify,
};
