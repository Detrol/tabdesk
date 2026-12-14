const { isMainThread, parentPort, workerData, Worker } = require('worker_threads');
const { execFile } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const kit = require('./kit');
const quotaKit = require('./quota-kit');

const CACHE_VERSION = 2;

function defaultDefinitions() {
  return [
    require('./definitions/claude'),
    require('./definitions/codex'),
    require('./definitions/antigravity'),
    require('./definitions/opencode'),
    require('./definitions/kimi'),
    require('./definitions/grok'),
    require('./definitions/droid'),
    require('./definitions/aider'),
    require('./definitions/cursor'),
  ];
}

function createWorkerExecCli(env) {
  return function workerExecCli(bin, args = [], opts = {}) {
    return new Promise((resolve) => {
      try {
        const child = execFile(
          bin,
          args,
          {
            timeout: opts.timeout || 8000,
            maxBuffer: opts.maxBuffer || 8 * 1024 * 1024,
            env: opts.env || env,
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

function createFileCache(cacheFile) {
  let cached = {};
  if (cacheFile) {
    const parsed = kit.readJson(cacheFile);
    if (
      parsed &&
      parsed.version === CACHE_VERSION &&
      parsed.files &&
      typeof parsed.files === 'object'
    ) {
      cached = parsed.files;
    }
  }
  const nextFiles = {};

  return {
    async read(key, st, compute) {
      const prev = cached[key];
      if (prev && prev.mtimeMs === st.mtimeMs && prev.size === st.size && prev.data !== undefined) {
        nextFiles[key] = prev;
        return prev.data;
      }
      const data = await compute();
      nextFiles[key] = { mtimeMs: st.mtimeMs, size: st.size, data };
      return data;
    },
    walSignature(dbFile) {
      try {
        const wal = fs.statSync(`${dbFile}-wal`);
        return `${wal.mtimeMs}:${wal.size}`;
      } catch (_) {
        return '0';
      }
    },
    flush() {
      if (!cacheFile) return;
      quotaKit.writeJsonAtomic(
        cacheFile,
        { version: CACHE_VERSION, files: nextFiles },
        { dirMode: 0o755, fileMode: 0o600 },
      );
    },
  };
}

async function collectAllStats(options = {}) {
  const homeDir = path.resolve(options.homeDir || os.homedir());
  const userDataDir = options.userDataDir ? path.resolve(options.userDataDir) : null;
  const env = { ...(options.env || process.env) };
  const nowMs =
    typeof options.nowMs === 'number' && Number.isFinite(options.nowMs)
      ? options.nowMs
      : Date.now();
  const cacheFile =
    options.cacheFile !== undefined
      ? options.cacheFile
      : userDataDir
        ? path.join(userDataDir, 'usage-stats-cache.json')
        : null;
  const definitions = Array.isArray(options.definitions)
    ? options.definitions
    : defaultDefinitions();
  const execCli =
    typeof options.execCli === 'function' ? options.execCli : createWorkerExecCli(env);

  const ctx = {
    homeDir,
    userDataDir,
    env,
    clock: { now: () => nowMs },
    execCli,
    kit,
  };

  const fileCache = createFileCache(cacheFile);
  const runtimeDayMaps = {};
  const labelsById = {};

  for (const def of definitions) {
    if (!def || !def.localUsage || typeof def.localUsage.collect !== 'function') continue;
    labelsById[def.id] = def.label || def.id;
    try {
      const days = await def.localUsage.collect(ctx, fileCache);
      if (days && typeof days === 'object') {
        runtimeDayMaps[def.id] = days;
      }
    } catch (_) {
      /* isolate per-runtime local usage scan failures */
    }
  }

  fileCache.flush();
  return quotaKit.aggregateUsage(runtimeDayMaps, labelsById, nowMs);
}

function runStatsWorker(options = {}) {
  const fallback = quotaKit.aggregateUsage({}, {}, options.nowMs || Date.now());
  return new Promise((resolve) => {
    let worker;
    try {
      worker = new Worker(__filename, {
        workerData: {
          homeDir: options.homeDir,
          userDataDir: options.userDataDir,
          env: options.env,
          nowMs: options.nowMs,
          cacheFile: options.cacheFile,
        },
      });
    } catch (_) {
      resolve(fallback);
      return;
    }

    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value || fallback);
    };

    worker.once('message', (msg) => {
      finish(msg);
      worker.terminate().catch(() => {});
    });
    worker.once('error', () => finish(fallback));
    worker.once('exit', (code) => {
      if (code !== 0) finish(fallback);
    });
  });
}

if (!isMainThread && parentPort && workerData) {
  collectAllStats(workerData)
    .then((result) => parentPort.postMessage(result))
    .catch(() => parentPort.postMessage(quotaKit.aggregateUsage({}, {}, Date.now())));
}

module.exports = {
  CACHE_VERSION,
  collectAllStats,
  runStatsWorker,
};
