const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const kit = require('./kit');
const sessionsKit = require('./sessions-kit');
const quotaKit = require('./quota-kit');
const statsWorker = require('./stats-worker');
const { createPortable } = require('./portable');
const { DEFAULT_DEFINITIONS } = require('./definitions');

const ASKING_BULLET = /^[ \t]{0,4}[●•][ \t]+\S/;
const ASKING_WRAP = /^[ \t]{2,}\S/;
const ASKING_OPTION = /^[ \t]{0,6}[❯›»▸]?[ \t]*\d+\.[ \t]+\S/;
const ASKING_MARKED = /^[ \t]{0,6}[❯›»▸][ \t]*\d+\.[ \t]+\S/;
const ASKING_HINT = /Enter to select[\s\S]{0,60}?to cancel/;
const ASKING_WORDED = /\bDo you want to (proceed|continue|allow|use)\b/;

const SHARED_BIN_DIRS = ['.local/bin', '.npm-global/bin', 'bin'];
const DISCOVERY_CACHE_MS = 5000;

const EMPTY_CAPABILITIES = Object.freeze({
  resume: false,
  continue: false,
  sessionStore: false,
  transcript: false,
  transcriptLinks: false,
  quota: false,
  localUsage: false,
  instructions: false,
  globalInstructions: false,
  memory: false,
  skills: false,
  plugins: false,
  pluginTrust: false,
  nativeSelection: false,
  dedupeRedraws: false,
});

function wrapExecCli(portExecCli, envProvider) {
  if (typeof portExecCli !== 'function') return kit.createDefaultExecCli(envProvider);
  return async function normalizedExecCli(bin, args = [], opts = {}) {
    try {
      const res = await portExecCli(bin, args, { env: envProvider(), ...opts });
      if (typeof res === 'string') {
        return { ok: true, stdout: res, stderr: '', error: null };
      }
      if (!res || typeof res !== 'object') {
        return { ok: false, stdout: '', stderr: '', error: null };
      }
      const ok = typeof res.ok === 'boolean' ? res.ok : !res.error;
      return {
        ok,
        stdout: res.stdout == null ? '' : String(res.stdout),
        stderr: res.stderr == null ? '' : String(res.stderr),
        error: res.error || null,
      };
    } catch (error) {
      return { ok: false, stdout: '', stderr: '', error };
    }
  };
}

function wrapExecUpgrade(portExecUpgrade, envProvider) {
  const runner =
    typeof portExecUpgrade === 'function'
      ? portExecUpgrade
      : kit.createDefaultExecUpgrade(envProvider);
  return async function normalizedExecUpgrade(bin, args = [], opts = {}) {
    try {
      const res = await runner(bin, args, {
        timeout: kit.DEFAULT_UPGRADE_TIMEOUT_MS,
        ...opts,
      });
      if (!res || typeof res !== 'object') {
        return {
          ok: false,
          code: null,
          timedOut: false,
          output: '',
          error: new Error('Upgrade failed'),
        };
      }
      const rawOutput =
        res.output != null
          ? String(res.output)
          : [res.stdout, res.stderr].filter(Boolean).join('\n');
      const output = kit.truncateOutputTail(rawOutput, kit.UPGRADE_OUTPUT_TAIL_BYTES);
      const timedOut = Boolean(res.timedOut);
      const ok = !timedOut && (typeof res.ok === 'boolean' ? res.ok : res.code === 0);
      return {
        ok,
        code: res.code == null ? null : res.code,
        timedOut,
        output,
        error: ok
          ? null
          : res.error instanceof Error
            ? res.error
            : new Error(String(res.error || (timedOut ? 'Upgrade timed out' : 'Upgrade failed'))),
      };
    } catch (error) {
      return {
        ok: false,
        code: null,
        timedOut: false,
        output: kit.truncateOutputTail(
          error && error.message ? error.message : String(error),
          kit.UPGRADE_OUTPUT_TAIL_BYTES,
        ),
        error,
      };
    }
  };
}

function normalizeSessionCounts(raw) {
  const counts = {};
  if (!raw) return counts;
  const entries = raw instanceof Map ? [...raw.entries()] : Object.entries(raw);
  for (const [id, value] of entries) {
    const n = Number(value);
    if (typeof id === 'string' && id && Number.isFinite(n) && n > 0) {
      counts[id] = Math.floor(n);
    }
  }
  return counts;
}

function createDefaultWatchFile() {
  return function defaultWatchFile(filePath, opts, listener) {
    const interval = (opts && opts.interval) || 4000;
    fs.watchFile(filePath, { interval }, listener);
    return () => fs.unwatchFile(filePath, listener);
  };
}

function createDefaultFetchJson() {
  return async function defaultFetchJson(url, opts = {}) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), opts.timeout || 10000);
      try {
        const res = await fetch(url, { ...opts, signal: controller.signal });
        const data = await res.json().catch(() => null);
        return { ok: res.ok, status: res.status, data, error: null };
      } finally {
        clearTimeout(timer);
      }
    } catch (error) {
      return { ok: false, status: 0, data: null, error };
    }
  };
}

function createMemorySettings() {
  const map = {};
  return {
    get: (key) => map[key],
    set: (key, value) => {
      map[key] = value;
      return true;
    },
    all: () => ({ ...map }),
  };
}

function resolveDefinitionHome(def, ctx) {
  if (!def || !def.homeDir) return null;
  if (typeof def.homeDir === 'function') return def.homeDir(ctx);
  if (typeof def.homeDir === 'string') return path.join(path.resolve(ctx.homeDir), def.homeDir);
  return null;
}

function resolveGlobalInstructionPath(def, ctx) {
  const globalSpec = def && def.instructions && def.instructions.global;
  if (!globalSpec) return null;
  if (typeof globalSpec === 'function') return globalSpec(ctx);
  if (typeof globalSpec === 'string') return path.join(path.resolve(ctx.homeDir), globalSpec);
  return null;
}

function sortedOptions(def) {
  const list = Array.isArray(def && def.options) ? def.options : [];
  return [...list].sort((a, b) => (a.order || 0) - (b.order || 0));
}

function capabilitiesOf(def) {
  return {
    resume: Boolean(def.launch && def.launch.resumeArgs),
    continue: Boolean(def.launch && def.launch.continueArgs),
    sessionStore: Boolean(def.sessions),
    transcript: Boolean(def.sessions && def.sessions.readTranscript),
    transcriptLinks: Boolean(
      def.sessions && (def.sessions.extractFileLinks || def.sessions.readTranscript),
    ),
    quota: Boolean(def.quota),
    localUsage: Boolean(def.localUsage),
    instructions: Boolean(
      def.instructions && (def.instructions.project || def.instructions.global),
    ),
    globalInstructions: Boolean(def.instructions && def.instructions.global),
    memory: Boolean(def.memory),
    skills: Boolean(def.extensions && def.extensions.skills),
    plugins: Boolean(def.extensions && def.extensions.plugins),
    pluginTrust: Boolean(
      def.extensions && def.extensions.plugins && def.extensions.plugins.requiresTrust,
    ),
    updates: Boolean(def.updates),
    updateCheck: Boolean(def.updates && def.updates.check),
    nativeSelection: Boolean(def.tui && def.tui.nativeSelection),
    dedupeRedraws: Boolean(def.tui && def.tui.dedupeRedraws),
  };
}

function extensionsDescriptorOf(def) {
  if (!def || !def.extensions) return null;
  const skillsSpec = def.extensions.skills || null;
  const pluginsSpec = def.extensions.plugins || null;
  const skillsScopes = [];
  if (skillsSpec) {
    if (skillsSpec.globalRoot || skillsSpec.global) skillsScopes.push('global');
    if (skillsSpec.projectRoot || skillsSpec.project) skillsScopes.push('project');
  }
  const pluginsScopes =
    pluginsSpec && Array.isArray(pluginsSpec.scopes) ? [...pluginsSpec.scopes] : [];
  const pluginsInstallScopes =
    pluginsSpec && Array.isArray(pluginsSpec.installScopes)
      ? [...pluginsSpec.installScopes]
      : [...pluginsScopes];
  return {
    skills: skillsSpec
      ? {
          scopes: skillsScopes,
          sharedScopes: Array.isArray(skillsSpec.sharedScopes) ? [...skillsSpec.sharedScopes] : [],
          nativeToggle: Boolean(skillsSpec.nativeToggle),
        }
      : null,
    plugins: pluginsSpec
      ? {
          driver: pluginsSpec.driver || 'cli',
          scopes: pluginsScopes,
          installScopes: pluginsInstallScopes,
          requiresTrust: Boolean(pluginsSpec.requiresTrust),
          toggleSupported: Boolean(pluginsSpec.toggleSupported),
        }
      : null,
  };
}

function normalizeLegacyRuntimeId(id) {
  if (id === 'gemini') return 'antigravity';
  if (id === 'shell') return null;
  return id;
}

function optionKey(optionId, runtimeId, projectPath) {
  return `${optionId}|${runtimeId}|${projectPath}`;
}

function findOption(def, optionId) {
  if (!def || !Array.isArray(def.options)) return null;
  return def.options.find((opt) => opt.id === optionId) || null;
}

function isOptionValueValid(option, value, ctx) {
  if (typeof value !== 'string' || !value) return false;
  if (option.validate) return Boolean(option.validate(value, ctx));
  return kit.SAFE_ID.test(value);
}

function lastBulletMessage(lines) {
  let start = -1;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (ASKING_BULLET.test(lines[i])) {
      start = i;
      break;
    }
  }
  if (start < 0) return '';
  const block = [lines[start]];
  for (let i = start + 1; i < lines.length && ASKING_WRAP.test(lines[i]); i += 1) {
    block.push(lines[i]);
  }
  return block.join(' ').trim();
}

function detectAsking(def, title, screen) {
  const tui = (def && def.tui) || {};
  const trimmedTitle = String(title || '').trim();
  if (
    trimmedTitle &&
    tui.askingTitlePattern instanceof RegExp &&
    tui.askingTitlePattern.test(trimmedTitle)
  ) {
    return { asking: true, askingSource: 'title' };
  }

  const text = typeof screen === 'string' ? screen : '';
  if (!text) return { asking: false, askingSource: null };

  if (Array.isArray(tui.askingScreenPatterns)) {
    for (const pattern of tui.askingScreenPatterns) {
      if (pattern instanceof RegExp && pattern.test(text)) {
        return { asking: true, askingSource: 'runtime-pattern' };
      }
    }
  }

  const lines = text.split('\n');
  let options = 0;
  let marked = false;
  for (const line of lines) {
    if (!ASKING_OPTION.test(line)) continue;
    options += 1;
    if (ASKING_MARKED.test(line)) marked = true;
  }
  if (marked && options >= 2) return { asking: true, askingSource: 'menu' };
  if (ASKING_HINT.test(text) || ASKING_WORDED.test(text)) {
    return { asking: true, askingSource: 'prompt' };
  }
  if (lastBulletMessage(lines).endsWith('?')) {
    return { asking: true, askingSource: 'question' };
  }
  return { asking: false, askingSource: null };
}

function fileExists(filePath) {
  try {
    return fs.statSync(filePath).isFile();
  } catch (_) {
    return false;
  }
}

function emptyStatsPayload() {
  return {
    today: { tokens: 0, msgs: 0 },
    week: { tokens: 0, msgs: 0 },
    total: { tokens: 0, msgs: 0, sessions: 0, days: 0 },
    peakDay: 0,
    peakWeek: 0,
    byRuntime: {},
  };
}

function failedUpgradeResolution(reason, installer = null) {
  return {
    ok: false,
    bin: null,
    args: null,
    command: null,
    upgradeCommand: null,
    installer,
    reason,
  };
}

function resolveUpgradeFor(def, ctx) {
  const spec = def && def.updates;
  if (!spec || typeof spec.upgrade !== 'function') {
    return failedUpgradeResolution('unsupported');
  }
  const res = spec.upgrade(ctx);
  if (!res || !res.ok || !res.bin || !Array.isArray(res.args)) {
    return failedUpgradeResolution(
      (res && res.reason) || 'unrecognized-installer',
      (res && res.installer) || null,
    );
  }
  const command = res.command || res.upgradeCommand || kit.formatCommand([res.bin, ...res.args]);
  return {
    ok: true,
    bin: res.bin,
    args: [...res.args],
    command,
    upgradeCommand: command,
    installer: res.installer || null,
    reason: null,
  };
}

function resolveUpgradeCommandFor(runtimeId, { byId, isInstalled, ctx }) {
  if (typeof runtimeId !== 'string' || !runtimeId || !byId.has(runtimeId)) {
    return failedUpgradeResolution('unknown-runtime');
  }
  const def = byId.get(runtimeId);
  if (!isInstalled(def)) {
    return failedUpgradeResolution('not-installed');
  }
  return resolveUpgradeFor(def, ctx);
}

function resolveUpgradeTerminalCommandFor(runtimeId, { byId, isInstalled, ctx }) {
  const resolved = resolveUpgradeCommandFor(runtimeId, { byId, isInstalled, ctx });
  if (resolved.ok && resolved.command) {
    return {
      ok: true,
      command: resolved.command,
      installer: resolved.installer || null,
      fallback: false,
      reason: null,
    };
  }
  if (resolved.reason === 'unknown-runtime' || resolved.reason === 'not-installed') {
    return {
      ok: false,
      command: null,
      installer: null,
      fallback: false,
      reason: resolved.reason,
    };
  }
  const def = byId.get(runtimeId);
  const spec = def && def.updates;
  if (spec && typeof spec.terminalFallback === 'function') {
    const fallbackCommand = spec.terminalFallback(ctx);
    if (typeof fallbackCommand === 'string' && fallbackCommand.trim()) {
      return {
        ok: true,
        command: fallbackCommand,
        installer: null,
        fallback: true,
        reason: resolved.reason || 'unrecognized-installer',
      };
    }
  }
  return {
    ok: false,
    command: null,
    installer: resolved.installer || null,
    fallback: false,
    reason: resolved.reason || 'unsupported',
  };
}

function createUpdateTracker({
  ctx,
  clock,
  installedDefinitions,
  execUpgrade,
  getActiveSessionCounts,
  isAutoUpdateEnabled = () => false,
  emit,
}) {
  let checking = false;
  let checkedAt = null;
  let inFlight = null;
  let disposed = false;
  let activeCounts = {};
  let activeRuntimeId = null;
  let draining = false;
  let idlePromise = null;
  let resolveIdle = null;
  const queue = [];
  const queuedSet = new Set();
  const deferredSet = new Set();
  const itemsById = new Map();

  function upgradeMetaFor(def) {
    const resolved = resolveUpgradeFor(def, ctx);
    return {
      upgradable: Boolean(resolved.ok && resolved.command),
      upgradeCommand: resolved.command || null,
      upgradeReason: resolved.ok ? null : resolved.reason || 'unrecognized-installer',
    };
  }

  function updateStateOf(id, existing = null) {
    if (activeRuntimeId === id) {
      return {
        updateStatus: 'updating',
        updateError: null,
        updateOutput: null,
        updating: true,
        deferred: false,
      };
    }
    if (queuedSet.has(id)) {
      return {
        updateStatus: 'queued',
        updateError: null,
        updateOutput: null,
        updating: true,
        deferred: false,
      };
    }
    if (deferredSet.has(id)) {
      return {
        updateStatus: 'deferred',
        updateError: null,
        updateOutput: null,
        updating: false,
        deferred: true,
      };
    }
    if (existing) {
      const updateStatus = existing.updateStatus || 'idle';
      return {
        updateStatus,
        updateError: existing.updateError || null,
        updateOutput: existing.updateOutput || null,
        updating: updateStatus === 'queued' || updateStatus === 'updating',
        deferred: false,
      };
    }
    return {
      updateStatus: 'idle',
      updateError: null,
      updateOutput: null,
      updating: false,
      deferred: false,
    };
  }

  function buildItemBase(def, overrides = {}) {
    const existing = itemsById.get(def.id) || null;
    const checkable = Boolean(def.updates && def.updates.check);
    const meta = upgradeMetaFor(def);
    return {
      id: def.id,
      label: def.label,
      installed: true,
      installedVersion: existing ? existing.installedVersion : null,
      latestVersion: existing ? existing.latestVersion : null,
      checkable,
      available: existing ? existing.available : false,
      status: existing
        ? existing.status
        : checking
          ? 'checking'
          : checkable
            ? 'idle'
            : 'uncheckable',
      error: existing ? existing.error : null,
      installer: existing ? existing.installer : null,
      ...meta,
      activeSessions: activeCounts[def.id] || 0,
      ...updateStateOf(def.id, existing),
      checkedAt: existing ? existing.checkedAt : null,
      ...overrides,
    };
  }

  function buildSnapshot() {
    const installed = installedDefinitions();
    const items = installed.map((def) => {
      const existing = itemsById.get(def.id);
      if (existing) {
        const isQueuedOrUpdating =
          existing.updateStatus === 'queued' || existing.updateStatus === 'updating';
        const deferred = deferredSet.has(def.id) && !isQueuedOrUpdating;
        return {
          ...existing,
          activeSessions: activeCounts[def.id] || 0,
          deferred,
          updateStatus: deferred ? 'deferred' : existing.updateStatus,
          updating: isQueuedOrUpdating,
        };
      }
      return buildItemBase(def);
    });
    return {
      checkedAt,
      checking,
      availableCount: items.filter((item) => item.checkable && item.available).length,
      items,
    };
  }

  function emitSnapshot() {
    if (disposed) return;
    emit({ type: 'updates', updates: buildSnapshot() });
  }

  async function refreshActiveSessions({ emitChange = false } = {}) {
    if (typeof getActiveSessionCounts !== 'function') return activeCounts;
    const prevJson = JSON.stringify(activeCounts);
    try {
      activeCounts = normalizeSessionCounts(await getActiveSessionCounts());
    } catch (_) {
      /* keep previous counts on read error */
    }
    for (const [id, item] of itemsById.entries()) {
      itemsById.set(id, { ...item, activeSessions: activeCounts[id] || 0 });
    }
    if (emitChange && JSON.stringify(activeCounts) !== prevJson) {
      emitSnapshot();
    }
    return activeCounts;
  }

  async function readInstalledVersion(def) {
    const spec = def.updates;
    const args = (spec && Array.isArray(spec.versionArgs) && spec.versionArgs) || ['--version'];
    try {
      const res = await ctx.execCli(def.bin, args, { timeout: 10000 });
      if (!res || !res.ok) {
        return {
          version: null,
          error: (res && (res.stderr || (res.error && res.error.message))) || null,
        };
      }
      const combined = [res.stdout, res.stderr].filter(Boolean).join('\n');
      const version = kit.normalizeVersion(combined);
      return { version, error: version ? null : 'Could not parse installed version' };
    } catch (err) {
      return { version: null, error: String((err && err.message) || err) };
    }
  }

  async function checkSingle(def, checkedAtIso) {
    const spec = def.updates || {};
    const checkable = typeof spec.check === 'function';
    const prev = itemsById.get(def.id) || null;
    const installer = typeof spec.detectInstaller === 'function' ? spec.detectInstaller(ctx) : null;
    const upgradeMeta = upgradeMetaFor(def);
    const activeSessions = activeCounts[def.id] || 0;
    const activeUpdate =
      activeRuntimeId === def.id || queuedSet.has(def.id)
        ? updateStateOf(def.id, prev)
        : { updateStatus: 'idle', updateError: null, updateOutput: null, updating: false };
    const verRes = await readInstalledVersion(def);
    let installedVersion = verRes.version || (prev ? prev.installedVersion : null);

    const common = {
      id: def.id,
      label: def.label,
      installed: true,
      installedVersion,
      installer,
      ...upgradeMeta,
      activeSessions,
      ...activeUpdate,
      checkedAt: checkedAtIso,
    };

    const preservedError =
      activeRuntimeId !== def.id &&
      !queuedSet.has(def.id) &&
      prev &&
      prev.updateStatus === 'error'
        ? {
            updateStatus: 'error',
            updateError: prev.updateError || null,
            updateOutput: prev.updateOutput || null,
            updating: false,
          }
        : null;

    if (!checkable) {
      return {
        ...common,
        ...(preservedError || {}),
        latestVersion: null,
        checkable: false,
        available: false,
        status: 'uncheckable',
        error: null,
      };
    }

    let checkRes;
    try {
      checkRes = await spec.check(ctx);
    } catch (err) {
      checkRes = { ok: false, error: String((err && err.message) || err) };
    }

    if (!checkRes || !checkRes.ok) {
      return {
        ...common,
        latestVersion: null,
        checkable: true,
        available: false,
        status: 'error',
        error: String((checkRes && checkRes.error) || 'Update check failed').trim(),
      };
    }

    if (!installedVersion && checkRes.current) installedVersion = checkRes.current;
    const latestVersion = checkRes.latest || null;
    if (!installedVersion && typeof checkRes.available !== 'boolean') {
      return {
        ...common,
        installedVersion: null,
        latestVersion,
        checkable: true,
        available: false,
        status: 'error',
        error: String(verRes.error || 'Could not determine installed version').trim(),
      };
    }

    const available =
      typeof checkRes.available === 'boolean'
        ? checkRes.available
        : Boolean(
            installedVersion && latestVersion && kit.isNewer(latestVersion, installedVersion),
          );

    return {
      ...common,
      ...(available && preservedError ? preservedError : {}),
      installedVersion,
      latestVersion,
      checkable: true,
      available,
      status: available ? 'available' : 'current',
      error: null,
    };
  }

  function isAutoUpdateEligible(def, item) {
    if (!def || !item || !item.checkable || !item.available) return false;
    return upgradeMetaFor(def).upgradable;
  }

  function resetDeferredItem(id) {
    deferredSet.delete(id);
    const existing = itemsById.get(id);
    if (existing && existing.updateStatus === 'deferred') {
      itemsById.set(id, {
        ...existing,
        updateStatus: 'idle',
        deferred: false,
        updateError: null,
        updateOutput: null,
        updating: false,
      });
      return true;
    }
    return false;
  }

  function clearAllDeferrals() {
    let changed = false;
    for (const id of [...deferredSet]) {
      if (resetDeferredItem(id)) changed = true;
    }
    for (const [id, item] of itemsById.entries()) {
      if (item && item.updateStatus === 'deferred') {
        itemsById.set(id, { ...item, updateStatus: 'idle', deferred: false, updating: false });
        changed = true;
      }
    }
    return changed;
  }

  function pruneStaleDeferrals(installed = installedDefinitions()) {
    const byInstalledId = new Map(installed.map((def) => [def.id, def]));
    let changed = false;
    for (const id of [...deferredSet]) {
      const def = byInstalledId.get(id);
      const item = def ? itemsById.get(id) : null;
      if (!def || !isAutoUpdateEligible(def, item)) {
        if (resetDeferredItem(id)) changed = true;
        else if (deferredSet.delete(id)) changed = true;
      }
    }
    for (const [id, item] of itemsById.entries()) {
      if (item && item.updateStatus === 'deferred') {
        const def = byInstalledId.get(id);
        if (!def || !isAutoUpdateEligible(def, item)) {
          if (resetDeferredItem(id)) changed = true;
        }
      }
    }
    return changed;
  }

  function applyAutoUpdatePolicy() {
    if (disposed) return false;
    if (!isAutoUpdateEnabled()) {
      return clearAllDeferrals();
    }
    const installed = installedDefinitions();
    let changed = pruneStaleDeferrals(installed);
    const toQueue = [];
    for (const def of installed) {
      const item = itemsById.get(def.id);
      if (!isAutoUpdateEligible(def, item)) continue;
      if (queuedSet.has(def.id) || activeRuntimeId === def.id) continue;
      if ((activeCounts[def.id] || 0) === 0) {
        deferredSet.delete(def.id);
        toQueue.push(def.id);
      } else if (!deferredSet.has(def.id) || item.updateStatus !== 'deferred') {
        deferredSet.add(def.id);
        itemsById.set(def.id, {
          ...item,
          updateStatus: 'deferred',
          deferred: true,
          updateError: null,
          updateOutput: null,
          updating: false,
        });
        changed = true;
      }
    }
    if (toQueue.length > 0) {
      enqueueIds(toQueue);
      return true;
    }
    return changed;
  }

  function setAutoUpdateEnabled(enabled) {
    if (disposed) return buildSnapshot();
    if (!enabled) {
      if (clearAllDeferrals()) emitSnapshot();
      return buildSnapshot();
    }
    if (applyAutoUpdatePolicy()) emitSnapshot();
    return buildSnapshot();
  }

  async function onSessionsChanged() {
    if (disposed) return buildSnapshot();
    const prevJson = JSON.stringify(activeCounts);
    await refreshActiveSessions({ emitChange: false });
    let changed = JSON.stringify(activeCounts) !== prevJson;
    if (!isAutoUpdateEnabled()) {
      if (clearAllDeferrals()) changed = true;
      if (changed) emitSnapshot();
      return buildSnapshot();
    }
    const installed = installedDefinitions();
    if (pruneStaleDeferrals(installed)) changed = true;
    const toQueue = [];
    for (const id of [...deferredSet]) {
      if (queuedSet.has(id) || activeRuntimeId === id) {
        deferredSet.delete(id);
        continue;
      }
      if ((activeCounts[id] || 0) === 0) {
        deferredSet.delete(id);
        toQueue.push(id);
      }
    }
    if (toQueue.length > 0) {
      enqueueIds(toQueue);
    } else if (changed) {
      emitSnapshot();
    }
    return buildSnapshot();
  }

  function checkUpdates({ trigger = 'background' } = {}) {
    if (inFlight) return inFlight;
    checking = true;
    emitSnapshot();

    const run = async () => {
      try {
        await refreshActiveSessions();
        const checkedAtIso = new Date(kit.nowOf(clock)).toISOString();
        const installed = installedDefinitions();
        const settled = await Promise.allSettled(
          installed.map((def) => checkSingle(def, checkedAtIso)),
        );
        const presentIds = new Set(installed.map((d) => d.id));
        for (const id of [...itemsById.keys()]) {
          if (!presentIds.has(id)) itemsById.delete(id);
        }
        for (let i = 0; i < settled.length; i++) {
          const def = installed[i];
          const outcome = settled[i];
          if (outcome.status === 'fulfilled') {
            itemsById.set(def.id, outcome.value);
          } else {
            const prev = itemsById.get(def.id) || null;
            itemsById.set(
              def.id,
              buildItemBase(def, {
                installedVersion: prev ? prev.installedVersion : null,
                latestVersion: null,
                available: false,
                status: 'error',
                error: String((outcome.reason && outcome.reason.message) || outcome.reason),
                checkedAt: checkedAtIso,
              }),
            );
          }
        }
        checkedAt = checkedAtIso;
        checking = false;
        if (trigger === 'background') {
          applyAutoUpdatePolicy();
        } else {
          pruneStaleDeferrals(installed);
        }
        const snapshot = buildSnapshot();
        emitSnapshot();
        return snapshot;
      } finally {
        const wasChecking = checking;
        checking = false;
        inFlight = null;
        if (wasChecking) emitSnapshot();
      }
    };

    inFlight = run();
    return inFlight;
  }

  async function executeSingleUpgrade(id) {
    const def = installedDefinitions().find((d) => d.id === id);
    if (!def) return;

    const resolved = resolveUpgradeFor(def, ctx);
    const prev = buildItemBase(def);
    if (!resolved.ok) {
      itemsById.set(id, {
        ...prev,
        upgradable: false,
        upgradeCommand: null,
        upgradeReason: resolved.reason || 'unrecognized-installer',
        updateStatus: 'error',
        updateError: resolved.reason || 'unrecognized-installer',
        updateOutput: null,
        updating: false,
      });
      emitSnapshot();
      return;
    }

    itemsById.set(id, {
      ...prev,
      updateStatus: 'updating',
      updateError: null,
      updateOutput: null,
      updating: true,
    });
    emitSnapshot();

    const upgradeRes = await execUpgrade(resolved.bin, resolved.args, {
      timeout: kit.DEFAULT_UPGRADE_TIMEOUT_MS,
    });

    if (disposed) return;

    // Always re-read installed version and installer metadata from disk after every upgrade.
    const verRes = await readInstalledVersion(def);
    if (disposed) return;

    const spec = def.updates || {};
    const installer = typeof spec.detectInstaller === 'function' ? spec.detectInstaller(ctx) : null;
    const upgradeMeta = upgradeMetaFor(def);
    const currentItem = itemsById.get(id) || prev;
    const installedVersion = verRes.version || currentItem.installedVersion || null;
    const checkable = Boolean(spec.check);
    const latestVersion = currentItem.latestVersion || null;
    const outputTail = upgradeRes.output || null;

    let available = currentItem.available;
    let status = currentItem.status;
    let updateStatus = 'done';
    let updateError = null;
    let updateOutput = null;

    if (upgradeRes.timedOut) {
      updateStatus = 'error';
      updateError = 'Update timed out after 3 minutes';
      updateOutput = outputTail;
    } else if (!upgradeRes.ok) {
      updateStatus = 'error';
      updateError = String(
        (upgradeRes.error && upgradeRes.error.message) || 'Update failed',
      ).trim();
      updateOutput = outputTail;
    } else if (checkable) {
      if (!verRes.version) {
        updateStatus = 'error';
        updateError = String(
          verRes.error || 'Could not verify installed version after update',
        ).trim();
        updateOutput = outputTail;
      } else if (latestVersion && kit.isNewer(latestVersion, verRes.version)) {
        available = true;
        status = 'available';
        updateStatus = 'error';
        updateError = `Still at ${verRes.version} after update (expected ${latestVersion})`;
        updateOutput = outputTail;
      } else if (latestVersion) {
        available = false;
        status = 'current';
      }
    }

    itemsById.set(id, {
      ...currentItem,
      installedVersion,
      installer,
      ...upgradeMeta,
      activeSessions: activeCounts[id] || 0,
      available,
      status,
      updateStatus,
      updateError,
      updateOutput,
      updating: false,
    });
    emitSnapshot();
  }

  function startDrain() {
    if (draining) return;
    draining = true;
    if (!idlePromise) {
      idlePromise = new Promise((resolve) => {
        resolveIdle = resolve;
      });
    }
    const run = async () => {
      try {
        while (!disposed && queue.length > 0) {
          const nextId = queue.shift();
          queuedSet.delete(nextId);
          activeRuntimeId = nextId;
          try {
            await executeSingleUpgrade(nextId);
          } catch (err) {
            const def = installedDefinitions().find((d) => d.id === nextId);
            if (def && !disposed) {
              itemsById.set(
                nextId,
                buildItemBase(def, {
                  updateStatus: 'error',
                  updateError: String((err && err.message) || err),
                  updateOutput: null,
                  updating: false,
                }),
              );
              emitSnapshot();
            }
          } finally {
            activeRuntimeId = null;
          }
        }
      } finally {
        draining = false;
        const done = resolveIdle;
        idlePromise = null;
        resolveIdle = null;
        if (done) done();
      }
    };
    run();
  }

  function enqueueIds(ids) {
    const queued = [];
    const skipped = [];
    for (const id of ids) {
      if (queuedSet.has(id) || activeRuntimeId === id) {
        skipped.push(id);
        continue;
      }
      const def = installedDefinitions().find((d) => d.id === id);
      if (!def) continue;
      deferredSet.delete(id);
      queuedSet.add(id);
      queue.push(id);
      itemsById.set(
        id,
        buildItemBase(def, {
          updateStatus: 'queued',
          deferred: false,
          updateError: null,
          updateOutput: null,
          updating: true,
        }),
      );
      queued.push(id);
    }
    if (queued.length > 0) {
      emitSnapshot();
      startDrain();
    }
    return { ok: true, queued, skipped };
  }

  async function updateRuntime(runtimeId, opts = {}) {
    const confirmed = Boolean(opts && opts.confirmed);
    const def = installedDefinitions().find((d) => d.id === runtimeId);
    if (!def) return { ok: false, reason: 'not-installed' };

    const resolved = resolveUpgradeFor(def, ctx);
    if (!resolved.ok) {
      return { ok: false, reason: resolved.reason || 'unrecognized-installer' };
    }

    if (queuedSet.has(runtimeId) || activeRuntimeId === runtimeId) {
      return { ok: true, queued: [], skipped: [runtimeId] };
    }

    await refreshActiveSessions();
    const count = activeCounts[runtimeId] || 0;
    if (count > 0 && !confirmed) {
      return {
        ok: false,
        needsConfirmation: true,
        busy: [{ id: def.id, name: def.label, count }],
      };
    }

    return enqueueIds([runtimeId]);
  }

  async function updateAllRuntimes(opts = {}) {
    const confirmed = Boolean(opts && opts.confirmed);
    await refreshActiveSessions();
    const installed = installedDefinitions();
    const targets = [];
    const alreadyActive = [];

    for (const def of installed) {
      const item = itemsById.get(def.id);
      if (!item || !item.checkable || !item.available) continue;
      const meta = upgradeMetaFor(def);
      if (!meta.upgradable) continue;
      if (queuedSet.has(def.id) || activeRuntimeId === def.id) {
        alreadyActive.push(def.id);
        continue;
      }
      targets.push(def);
    }

    if (targets.length === 0) {
      return { ok: true, queued: [], skipped: alreadyActive };
    }

    const busy = targets
      .filter((def) => (activeCounts[def.id] || 0) > 0)
      .map((def) => ({ id: def.id, name: def.label, count: activeCounts[def.id] }));
    if (busy.length > 0 && !confirmed) {
      return { ok: false, needsConfirmation: true, busy };
    }

    const res = enqueueIds(targets.map((def) => def.id));
    return {
      ok: true,
      queued: res.queued,
      skipped: [...alreadyActive, ...res.skipped],
    };
  }

  function whenIdle() {
    return idlePromise || Promise.resolve();
  }

  function clear() {
    disposed = true;
    queue.length = 0;
    queuedSet.clear();
    deferredSet.clear();
    itemsById.clear();
    if (resolveIdle) {
      const done = resolveIdle;
      idlePromise = null;
      resolveIdle = null;
      done();
    }
  }

  return {
    getState: buildSnapshot,
    checkUpdates,
    refreshActiveSessions,
    onSessionsChanged,
    setAutoUpdateEnabled,
    updateRuntime,
    updateAllRuntimes,
    whenIdle,
    clear,
  };
}

function createAgentRuntimes(options = {}) {
  const homeDir = path.resolve(options.homeDir || os.homedir());
  const getUserDataDir = () => {
    const raw =
      typeof options.userDataDir === 'function' ? options.userDataDir() : options.userDataDir;
    return raw ? path.resolve(raw) : null;
  };
  const getProjectsRoot = () => {
    const raw =
      typeof options.projectsRoot === 'function' ? options.projectsRoot() : options.projectsRoot;
    return raw ? path.resolve(raw) : null;
  };
  const getAppVersion = () =>
    (typeof options.appVersion === 'function' ? options.appVersion() : options.appVersion) || null;
  const getHostname = () =>
    (typeof options.hostname === 'function' ? options.hostname() : options.hostname) ||
    os.hostname();
  const env = { ...(options.env || process.env) };
  const settings = options.settings || createMemorySettings();
  const isValidProject =
    typeof options.isValidProject === 'function' ? options.isValidProject : () => true;
  const definitions = Array.isArray(options.definitions)
    ? options.definitions
    : DEFAULT_DEFINITIONS;
  const byId = new Map(definitions.map((def) => [def.id, def]));

  const rawPorts = options.ports || {};
  const clock = rawPorts.clock || { now: () => Date.now() };
  const execCli = wrapExecCli(rawPorts.execCli, () => env);
  const execUpgrade = wrapExecUpgrade(rawPorts.execUpgrade, () => env);
  const getActiveSessionCounts = rawPorts.getActiveSessionCounts || null;
  const fetchJson = rawPorts.fetchJson || createDefaultFetchJson();
  const readKeyring = quotaKit.wrapReadKeyring(rawPorts.readKeyring, () => env, homeDir);
  const watchFile = rawPorts.watchFile || createDefaultWatchFile();

  const choiceCache = kit.createChoiceCache();
  const quotaCache = kit.createQuotaCache();
  const listeners = new Set();

  const ctx = {
    homeDir,
    get userDataDir() {
      return getUserDataDir();
    },
    env,
    clock,
    execCli,
    fetchJson,
    readKeyring,
    choiceCache,
    quotaCache,
    kit,
  };

  let discoveryCache = null;
  let discoveryAt = 0;

  function invalidateDiscovery() {
    discoveryCache = null;
    discoveryAt = 0;
  }

  function isInstalled(def) {
    return kit.onPath(def.bin, env.PATH);
  }

  function installedDefinitions() {
    const now = kit.nowOf(clock);
    if (discoveryCache && now - discoveryAt < DISCOVERY_CACHE_MS) {
      return discoveryCache;
    }
    discoveryCache = definitions.filter((def) => isInstalled(def));
    discoveryAt = now;
    return discoveryCache;
  }

  function bootstrapPath() {
    const candidates = [];
    for (const def of definitions) {
      const dirs = typeof def.binDirs === 'function' ? def.binDirs(ctx) : def.binDirs || [];
      for (const rel of dirs) {
        const abs = path.isAbsolute(rel) ? rel : path.join(homeDir, rel);
        if (!candidates.includes(abs)) candidates.push(abs);
      }
    }
    for (const rel of SHARED_BIN_DIRS) {
      const abs = path.join(homeDir, rel);
      if (!candidates.includes(abs)) candidates.push(abs);
    }

    const existing = String(env.PATH || '')
      .split(path.delimiter)
      .filter(Boolean);
    const toPrepend = [];
    for (const dir of candidates) {
      if (existing.includes(dir) || toPrepend.includes(dir)) continue;
      try {
        if (fs.statSync(dir).isDirectory()) toPrepend.push(dir);
      } catch (_) {
        /* directory does not exist */
      }
    }

    if (toPrepend.length > 0) {
      env.PATH = [...toPrepend, ...existing].join(path.delimiter);
      invalidateDiscovery();
      if (watchersActive) reconcileConfigWatchers();
    }
    return env.PATH || '';
  }

  function readProjectRuntimesMap() {
    const unified = settings.get('projectRuntimes');
    if (unified && typeof unified === 'object') {
      return { ...unified };
    }
    const legacy = settings.get('projectAgents');
    if (!legacy || typeof legacy !== 'object') return {};
    const out = {};
    for (const [proj, rawId] of Object.entries(legacy)) {
      const mapped = normalizeLegacyRuntimeId(rawId);
      if (mapped === null || byId.has(mapped)) {
        out[proj] = mapped;
      }
    }
    return out;
  }

  function readConfiguredDefaultRuntime() {
    const raw = settings.get('defaultRuntime');
    if (raw == null) return null;
    const mapped = normalizeLegacyRuntimeId(raw);
    return typeof mapped === 'string' && byId.has(mapped) ? mapped : null;
  }

  function resolveFallbackRuntime() {
    const installed = installedDefinitions();
    const has = (id) => installed.some((d) => d.id === id);
    const configuredDefault = readConfiguredDefaultRuntime();
    if (configuredDefault && has(configuredDefault)) return configuredDefault;
    return installed.length > 0 ? installed[0].id : null;
  }

  function resolveRuntimeForProject(projectPath) {
    const installed = installedDefinitions();
    const has = (id) => installed.some((d) => d.id === id);
    if (projectPath) {
      const map = readProjectRuntimesMap();
      if (Object.prototype.hasOwnProperty.call(map, projectPath)) {
        const stored = map[projectPath];
        if (stored === null) return null;
        if (typeof stored === 'string' && has(stored)) return stored;
      }
    }
    return resolveFallbackRuntime();
  }

  function emit(event) {
    for (const listener of [...listeners]) {
      try {
        listener(event);
      } catch (_) {
        /* listener isolation */
      }
    }
  }

  function descriptorOf(def, installedFlag) {
    const tui = def.tui || {};
    const askingTitlePattern =
      tui.askingTitlePattern instanceof RegExp
        ? { source: tui.askingTitlePattern.source, flags: tui.askingTitlePattern.flags }
        : null;

    return {
      id: def.id,
      label: def.label,
      hint: def.hint || null,
      installed: Boolean(installedFlag),
      capabilities: capabilitiesOf(def),
      options: sortedOptions(def).map((opt) => ({
        id: opt.id,
        labelKey: opt.labelKey,
        order: opt.order || 0,
        onDefault: opt.onDefault || 'omit',
        defaultValue: opt.readDefault ? opt.readDefault(ctx) : 'default',
      })),
      tui: {
        nativeSelection: Boolean(tui.nativeSelection),
        dedupeRedraws: Boolean(tui.dedupeRedraws),
        askingTitlePattern,
      },
      extensions: extensionsDescriptorOf(def),
    };
  }

  let watchersActive = false;
  const watchedDefaults = new Map(); // runtimeId -> { [optId]: defaultVal }
  const activeWatchers = new Map(); // resolved file -> { unwatch, runtimes: Set<def> }

  function readRuntimeDefaults(def) {
    const out = {};
    for (const opt of sortedOptions(def)) {
      out[opt.id] = opt.readDefault ? opt.readDefault(ctx) : 'default';
    }
    return out;
  }

  function clearConfigWatchers() {
    for (const entry of activeWatchers.values()) {
      try {
        if (entry && typeof entry.unwatch === 'function') entry.unwatch();
      } catch (_) {
        /* already unwatched */
      }
    }
    activeWatchers.clear();
    watchedDefaults.clear();
    watchersActive = false;
  }

  function reconcileConfigWatchers(extraRuntimeId = null) {
    watchersActive = true;
    const targetDefs = new Map();
    for (const def of installedDefinitions()) {
      targetDefs.set(def.id, def);
    }
    if (extraRuntimeId && byId.has(extraRuntimeId)) {
      targetDefs.set(extraRuntimeId, byId.get(extraRuntimeId));
    }

    const desiredFiles = new Map(); // resolved file -> Set<def>
    for (const def of targetDefs.values()) {
      if (!watchedDefaults.has(def.id)) {
        watchedDefaults.set(def.id, readRuntimeDefaults(def));
      }
      for (const opt of sortedOptions(def)) {
        const files = typeof opt.configFiles === 'function' ? opt.configFiles(ctx) : [];
        for (const f of files || []) {
          if (!f) continue;
          const resolved = path.resolve(f);
          let set = desiredFiles.get(resolved);
          if (!set) {
            set = new Set();
            desiredFiles.set(resolved, set);
          }
          set.add(def);
        }
      }
    }

    for (const [file, entry] of [...activeWatchers.entries()]) {
      if (!desiredFiles.has(file)) {
        activeWatchers.delete(file);
        try {
          if (entry && typeof entry.unwatch === 'function') entry.unwatch();
        } catch (_) {
          /* already unwatched */
        }
      }
    }

    for (const id of [...watchedDefaults.keys()]) {
      if (!targetDefs.has(id)) watchedDefaults.delete(id);
    }

    for (const [file, defs] of desiredFiles.entries()) {
      const existing = activeWatchers.get(file);
      if (existing) {
        existing.runtimes = defs;
        continue;
      }
      const entry = { unwatch: null, runtimes: defs };
      const onTick = () => {
        if (activeWatchers.get(file) !== entry) return;
        for (const def of entry.runtimes) {
          const prevDefaults = watchedDefaults.get(def.id) || {};
          const nextDefaults = readRuntimeDefaults(def);
          let changed = false;
          for (const [k, v] of Object.entries(nextDefaults)) {
            if (prevDefaults[k] !== v) {
              changed = true;
              break;
            }
          }
          if (!changed) continue;
          watchedDefaults.set(def.id, nextDefaults);
          emit({ kind: 'config', runtimeId: def.id, defaults: { ...nextDefaults } });
        }
      };
      entry.unwatch = watchFile(file, { interval: 4000 }, onTick);
      activeWatchers.set(file, entry);
    }
  }

  function selectRuntime({ projectPath, runtimeId } = {}) {
    if (!projectPath || typeof projectPath !== 'string') {
      return { ok: false, error: 'no project' };
    }
    if (runtimeId !== null && !byId.has(runtimeId)) {
      return { ok: false, error: 'unknown runtime' };
    }
    const map = readProjectRuntimesMap();
    map[projectPath] = runtimeId;
    settings.set('projectRuntimes', map);
    const resolved = resolveRuntimeForProject(projectPath);
    reconcileConfigWatchers(resolved);
    emit({ kind: 'selection', projectPath, runtimeId: resolved });
    return { ok: true, runtimeId: resolved };
  }

  function setDefaultRuntime(runtimeId) {
    if (runtimeId !== null && !byId.has(runtimeId)) {
      return { ok: false, error: 'unknown runtime' };
    }
    settings.set('defaultRuntime', runtimeId);
    const fallbackRuntime = resolveFallbackRuntime();
    emit({ kind: 'defaultRuntime', runtimeId, fallbackRuntime });
    return { ok: true, defaultRuntime: runtimeId, fallbackRuntime };
  }

  function readLaunchOptionsMap() {
    const unified = settings.get('projectLaunchOptions');
    if (unified && typeof unified === 'object') {
      return { ...unified };
    }
    const out = {};
    const migrateTable = (legacyMap, optionId, allowUnprefixedClaude) => {
      if (!legacyMap || typeof legacyMap !== 'object') return;
      for (const [rawKey, rawVal] of Object.entries(legacyMap)) {
        if (typeof rawVal !== 'string' || !rawVal || rawVal === 'default') continue;
        let runtimeId;
        let proj;
        const sep = rawKey.indexOf('|');
        if (sep < 0) {
          if (!allowUnprefixedClaude) continue;
          runtimeId = 'claude';
          proj = rawKey;
        } else {
          runtimeId = rawKey.slice(0, sep);
          proj = rawKey.slice(sep + 1);
        }
        // Retired 'gemini' model picks intentionally do not migrate to 'antigravity'
        const def = byId.get(runtimeId);
        const opt = findOption(def, optionId);
        if (!opt || !proj) continue;
        if (!isOptionValueValid(opt, rawVal, ctx)) continue;
        out[optionKey(optionId, runtimeId, proj)] = rawVal;
      }
    };

    migrateTable(settings.get('projectModels'), 'model', true);
    migrateTable(settings.get('projectEfforts'), 'effort', false);
    migrateTable(settings.get('projectAutonomies'), 'autonomy', false);
    return out;
  }

  function readLaunchOption(projectPath, runtimeId, option) {
    if (!projectPath || !option) return 'default';
    const map = readLaunchOptionsMap();
    const raw = map[optionKey(option.id, runtimeId, projectPath)];
    if (typeof raw === 'string' && isOptionValueValid(option, raw, ctx)) {
      return raw;
    }
    return 'default';
  }

  function setLaunchOption({ projectPath, runtimeId, optionId, value } = {}) {
    if (!projectPath || typeof projectPath !== 'string') {
      return { ok: false, error: 'no project' };
    }
    const def = byId.get(runtimeId);
    if (!def) return { ok: false, error: 'unknown runtime' };
    const opt = findOption(def, optionId);
    if (!opt) return { ok: false, error: 'unsupported option' };
    if (value !== 'default' && !isOptionValueValid(opt, String(value), ctx)) {
      return { ok: false, error: 'invalid option value' };
    }
    const map = readLaunchOptionsMap();
    const key = optionKey(optionId, runtimeId, projectPath);
    if (value === 'default') delete map[key];
    else map[key] = value;
    settings.set('projectLaunchOptions', map);
    const stored = readLaunchOption(projectPath, runtimeId, opt);
    emit({ kind: 'option', projectPath, runtimeId, optionId, value: stored });
    return { ok: true, value: stored };
  }

  function bootSnapshot() {
    const installed = installedDefinitions();
    if (watchersActive) reconcileConfigWatchers();
    const installedIds = new Set(installed.map((d) => d.id));
    return {
      installed: installed.map((def) => descriptorOf(def, true)),
      catalog: definitions.map((def) => descriptorOf(def, installedIds.has(def.id))),
      defaultRuntime: readConfiguredDefaultRuntime(),
      fallbackRuntime: resolveFallbackRuntime(),
      byProject: readProjectRuntimesMap(),
      launchOptions: readLaunchOptionsMap(),
    };
  }

  async function getState(projectPathOrOpts) {
    const opts =
      typeof projectPathOrOpts === 'string'
        ? { projectPath: projectPathOrOpts }
        : projectPathOrOpts || {};
    const projectPath = opts.projectPath || null;
    const runtimeId =
      opts.runtimeId !== undefined ? opts.runtimeId : resolveRuntimeForProject(projectPath);

    reconcileConfigWatchers(runtimeId);

    if (runtimeId === null || !byId.has(runtimeId)) {
      return {
        projectPath,
        runtimeId: null,
        descriptor: null,
        capabilities: { ...EMPTY_CAPABILITIES },
        options: [],
      };
    }

    const def = byId.get(runtimeId);
    const installedIds = new Set(installedDefinitions().map((d) => d.id));
    const descriptor = descriptorOf(def, installedIds.has(def.id));
    const orderedOptions = sortedOptions(def);
    const resolvedOptions = await Promise.all(
      orderedOptions.map(async (opt) => {
        const choices = opt.choices
          ? await Promise.resolve(opt.choices(ctx))
          : [kit.DEFAULT_CHOICE];
        const resolvedDefault = opt.readDefault ? opt.readDefault(ctx) : 'default';
        const value = readLaunchOption(projectPath, def.id, opt);
        return {
          id: opt.id,
          labelKey: opt.labelKey,
          order: opt.order || 0,
          onDefault: opt.onDefault || 'omit',
          value,
          resolvedDefault,
          choices: choices.map((c) => ({ id: c.id, label: c.label, hint: c.hint || null })),
        };
      }),
    );

    return {
      projectPath,
      runtimeId: def.id,
      descriptor,
      capabilities: descriptor.capabilities,
      options: resolvedOptions,
    };
  }

  function applyLaunchOptions(def, projectPath, explicitOptions) {
    const extraArgs = [];
    const extraEnv = {};
    const selectedOptions = {};
    const appliedOptions = {};

    for (const opt of sortedOptions(def)) {
      const hasExplicit =
        explicitOptions && Object.prototype.hasOwnProperty.call(explicitOptions, opt.id);
      const rawValue = hasExplicit
        ? explicitOptions[opt.id]
        : readLaunchOption(projectPath, def.id, opt);
      const selected = rawValue == null || rawValue === '' ? 'default' : String(rawValue);
      selectedOptions[opt.id] = selected;

      if (selected !== 'default' && !isOptionValueValid(opt, selected, ctx)) {
        return { ok: false, error: 'invalid option value', optionId: opt.id };
      }

      let toApply = null;
      if (selected === 'default') {
        if (opt.onDefault === 'inject') {
          const defVal = opt.readDefault ? opt.readDefault(ctx) : opt.fallback;
          const resolved = isOptionValueValid(opt, defVal, ctx) ? defVal : opt.fallback;
          if (resolved && isOptionValueValid(opt, resolved, ctx)) {
            toApply = resolved;
          }
        }
      } else {
        toApply = selected;
      }

      if (!toApply || !opt.apply) continue;
      const patch = opt.apply(toApply, ctx) || {};
      appliedOptions[opt.id] = toApply;
      if (Array.isArray(patch.args)) {
        for (const arg of patch.args) extraArgs.push(String(arg));
      }
      if (patch.env && typeof patch.env === 'object') {
        for (const [k, v] of Object.entries(patch.env)) {
          if (!kit.SAFE_ENV_KEY.test(k)) {
            return { ok: false, error: 'invalid env key', optionId: opt.id };
          }
          const str = String(v);
          if (/[\r\n\0]/.test(str)) {
            return { ok: false, error: 'invalid env value', optionId: opt.id };
          }
          extraEnv[k] = str;
        }
      }
    }

    return { ok: true, extraArgs, extraEnv, selectedOptions, appliedOptions };
  }

  function resolveLaunch(intent = {}) {
    let session = null;
    if (intent.session !== undefined && intent.session !== null) {
      if (typeof intent.session !== 'string' || !kit.SAFE_TMUX_SESSION.test(intent.session)) {
        return { ok: false, error: 'invalid session name' };
      }
      session = intent.session;
    }

    const projectPath = intent.projectPath || intent.cwd || null;
    const runtimeId =
      intent.runtimeId !== undefined ? intent.runtimeId : resolveRuntimeForProject(projectPath);

    if (runtimeId === null) {
      return {
        ok: true,
        runtimeId: null,
        isShell: true,
        bin: null,
        args: [],
        argv: [],
        command: null,
        env: { PATH: env.PATH || '' },
        selectedOptions: {},
        appliedOptions: {},
        sessionPrefix: 'shell',
        session,
      };
    }

    const def = byId.get(runtimeId);
    if (!def) return { ok: false, error: 'unknown runtime' };

    const launchSpec = def.launch || {};
    const baseArgs = Array.isArray(launchSpec.baseArgs) ? [...launchSpec.baseArgs] : [];
    const launchEnv = { PATH: env.PATH || '' };

    if (intent.resume) {
      const resume = intent.resume;
      let resumeArgs = null;
      if (resume.id != null) {
        const idStr = String(resume.id);
        if (!kit.SAFE_SESSION_ID.test(idStr)) {
          return { ok: false, error: 'invalid session id' };
        }
        if (!Array.isArray(launchSpec.resumeArgs)) {
          return { ok: false, error: 'runtime does not support resume' };
        }
        resumeArgs = launchSpec.resumeArgs.map((tok) => tok.replace('{id}', idStr));
      } else {
        if (!Array.isArray(launchSpec.continueArgs)) {
          return { ok: false, error: 'runtime does not support continue' };
        }
        resumeArgs = [...launchSpec.continueArgs];
      }

      const args = [...baseArgs, ...resumeArgs];
      const argv = [def.bin, ...args];
      return {
        ok: true,
        runtimeId: def.id,
        isShell: false,
        bin: def.bin,
        args,
        argv,
        command: kit.formatCommand(argv),
        env: launchEnv,
        selectedOptions: {},
        appliedOptions: {},
        sessionPrefix: def.id,
        session,
      };
    }

    const applied = applyLaunchOptions(def, projectPath, intent.options || null);
    if (!applied.ok) return applied;

    const args = [...baseArgs, ...applied.extraArgs];
    const argv = [def.bin, ...args];
    return {
      ok: true,
      runtimeId: def.id,
      isShell: false,
      bin: def.bin,
      args,
      argv,
      command: kit.formatCommand(argv),
      env: { ...launchEnv, ...applied.extraEnv },
      selectedOptions: applied.selectedOptions,
      appliedOptions: applied.appliedOptions,
      sessionPrefix: def.id,
      session,
    };
  }

  const screenDigests = new Map();

  function classifyScreen({
    runtimeId = null,
    sessionKey = null,
    pane = null,
    stamp = null,
    screen,
    title = null,
  } = {}) {
    const def = runtimeId ? byId.get(runtimeId) : null;
    const dedupeRedraws = Boolean(def && def.tui && def.tui.dedupeRedraws);
    let redrawSuppressed = false;
    let effectiveStamp = stamp;

    if (dedupeRedraws) {
      const key = sessionKey || pane;
      if (key) {
        const prior = screenDigests.get(key);
        const samePane = prior && (!pane || prior.pane === pane);
        if (typeof screen === 'string') {
          const digest = crypto.createHash('sha256').update(screen).digest('hex');
          if (samePane && prior.digest && prior.digest === digest) {
            redrawSuppressed = true;
            effectiveStamp = prior.at;
            screenDigests.set(key, { pane, stamp, at: prior.at, digest });
          } else {
            screenDigests.set(key, { pane, stamp, at: stamp, digest });
          }
        } else if (screen === undefined && stamp != null && samePane && prior.stamp === stamp) {
          effectiveStamp = prior.at;
          redrawSuppressed = prior.at !== stamp;
        } else if (screen === null && stamp != null) {
          screenDigests.set(key, { pane, stamp, at: stamp, digest: null });
        }
      }
    }

    const { asking, askingSource } = detectAsking(def, title, screen);
    return {
      asking,
      askingSource,
      redrawSuppressed,
      effectiveStamp,
      dedupeRedraws,
    };
  }

  function pruneScreenState(activeKeys) {
    const keep = new Set(activeKeys || []);
    for (const key of screenDigests.keys()) {
      if (!keep.has(key)) screenDigests.delete(key);
    }
  }

  function instructionPathFor(runtimeId, scope, projectPath) {
    const def = byId.get(runtimeId);
    if (!def || !def.instructions) return null;
    if (scope === 'global') return resolveGlobalInstructionPath(def, ctx);
    if (scope === 'project' && def.instructions.project && isValidProject(projectPath)) {
      return path.join(path.resolve(projectPath), def.instructions.project);
    }
    return null;
  }

  const instructions = {
    list(projectPath) {
      if (!isValidProject(projectPath)) return [];
      const resolvedProj = path.resolve(projectPath);
      return installedDefinitions()
        .filter((def) => def.instructions && (def.instructions.project || def.instructions.global))
        .map((def) => {
          const projectName = def.instructions.project || null;
          const projectFilePath = projectName ? path.join(resolvedProj, projectName) : null;
          const globalPath = resolveGlobalInstructionPath(def, ctx);
          return {
            id: def.id,
            label: def.label,
            projectFile: projectFilePath
              ? { name: projectName, path: projectFilePath, exists: fileExists(projectFilePath) }
              : null,
            globalFile: globalPath
              ? {
                  name: path.basename(globalPath),
                  path: globalPath,
                  exists: fileExists(globalPath),
                }
              : null,
          };
        });
    },
    read(runtimeId, scope, projectPath) {
      const file = instructionPathFor(runtimeId, scope, projectPath);
      if (!file) return { ok: false, error: 'no such file' };
      try {
        return { ok: true, path: file, content: fs.readFileSync(file, 'utf8'), exists: true };
      } catch (err) {
        if (err && err.code === 'ENOENT') {
          return { ok: true, path: file, content: '', exists: false };
        }
        return { ok: false, error: String((err && err.message) || err) };
      }
    },
    write(runtimeId, scope, projectPath, content) {
      const file = instructionPathFor(runtimeId, scope, projectPath);
      if (!file) return { ok: false, error: 'no such file' };
      if (typeof content !== 'string') return { ok: false, error: 'no content' };
      try {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, content, 'utf8');
        return { ok: true, path: file };
      } catch (err) {
        return { ok: false, error: String((err && err.message) || err) };
      }
    },
  };

  function protectedSyncPaths() {
    const out = new Set();
    for (const def of definitions) {
      if (def.instructions && def.instructions.project) {
        out.add(def.instructions.project);
      }
      if (Array.isArray(def.syncProtected)) {
        for (const entry of def.syncProtected) {
          if (typeof entry === 'string' && entry.trim()) out.add(entry.trim());
        }
      }
    }
    return [...out];
  }

  async function listSessions({ cwd, runtimeIds = null } = {}) {
    if (!cwd) return [];
    const targetDefs = Array.isArray(runtimeIds)
      ? runtimeIds.map((id) => byId.get(id)).filter(Boolean)
      : installedDefinitions();

    const rows = [];
    await Promise.all(
      targetDefs.map(async (def) => {
        if (!def.sessions || typeof def.sessions.list !== 'function') return;
        const found = await Promise.resolve(def.sessions.list(ctx, cwd)).catch(() => []);
        if (!Array.isArray(found)) return;
        for (const row of found) {
          if (!row || !kit.SAFE_SESSION_ID.test(String(row.id || ''))) continue;
          rows.push({
            runtimeId: def.id,
            id: String(row.id),
            title: row.title || null,
            at: Number(row.at) || 0,
            born: Number(row.born) || 0,
          });
        }
      }),
    );

    return rows.sort((a, b) => b.at - a.at);
  }

  async function reconcileSessions({
    runtimeId = null,
    cwd = null,
    sessions = [],
    claimedIds = [],
  } = {}) {
    const def = runtimeId ? byId.get(runtimeId) : null;
    if (!def || !def.sessions) {
      return { ok: false, reason: 'unsupported', matches: [] };
    }
    if (typeof def.sessions.reconcile === 'function') {
      return def.sessions.reconcile(ctx, { cwd, sessions, claimedIds });
    }
    if (!cwd || typeof def.sessions.list !== 'function') {
      return { ok: true, matches: [] };
    }
    const rawRows = await Promise.resolve(def.sessions.list(ctx, cwd)).catch(() => []);
    const rows = Array.isArray(rawRows)
      ? rawRows
          .filter((row) => row && kit.SAFE_SESSION_ID.test(String(row.id || '')))
          .map((row) => ({
            runtimeId: def.id,
            id: String(row.id),
            title: row.title || null,
            at: Number(row.at) || 0,
            born: Number(row.born) || 0,
          }))
      : [];
    return sessionsKit.reconcileRuntimeSessions({
      runtimeId: def.id,
      rows,
      sessions,
      claimedIds,
    });
  }

  async function lookupSessionTitles({ runtimeId = null, sessionIds = [] } = {}) {
    if (!runtimeId || !Array.isArray(sessionIds) || sessionIds.length === 0) return new Map();
    const def = byId.get(runtimeId);
    if (!def || !def.sessions || typeof def.sessions.lookupTitles !== 'function') {
      return new Map();
    }
    const safe = [...new Set(sessionIds)]
      .filter((id) => typeof id === 'string' && kit.SAFE_SESSION_ID.test(id))
      .slice(0, 64);
    if (safe.length === 0) return new Map();
    const result = await Promise.resolve(def.sessions.lookupTitles(ctx, safe)).catch(
      () => new Map(),
    );
    return result instanceof Map ? result : new Map();
  }

  async function readTranscript({ runtimeId = null, cwd = null, sessionId = null } = {}) {
    if (!runtimeId || !kit.SAFE_SESSION_ID.test(String(sessionId || ''))) return null;
    const def = byId.get(runtimeId);
    if (!def || !def.sessions || typeof def.sessions.readTranscript !== 'function') return null;
    return def.sessions.readTranscript(ctx, { cwd, sessionId: String(sessionId) });
  }

  async function extractTranscriptLinks({
    runtimeId = null,
    cwd = null,
    projectPath = null,
    sessionId = null,
  } = {}) {
    if (!runtimeId) return [];
    const hasSessionId = sessionId !== null && sessionId !== undefined && sessionId !== '';
    if (hasSessionId && !kit.SAFE_SESSION_ID.test(String(sessionId))) return [];
    if (!hasSessionId && !cwd && !projectPath) return [];
    const def = byId.get(runtimeId);
    if (!def || !def.sessions || typeof def.sessions.extractFileLinks !== 'function') return [];
    const links = await def.sessions.extractFileLinks(ctx, {
      cwd,
      projectPath: projectPath || cwd,
      sessionId: hasSessionId ? String(sessionId) : null,
    });
    return Array.isArray(links) ? links : [];
  }

  async function getQuota(runtimeId) {
    if (runtimeId == null) return { ok: false, reason: 'unsupported' };
    const def = byId.get(runtimeId);
    if (!def || !def.quota || typeof def.quota.fetch !== 'function') {
      return { ok: false, reason: 'unsupported' };
    }
    const fingerprint =
      typeof def.quota.fingerprint === 'function'
        ? await Promise.resolve(def.quota.fingerprint(ctx))
        : 'default';
    return quotaCache.fetch(def.id, fingerprint, () => def.quota.fetch(ctx), clock);
  }

  async function getStats() {
    const withLocalUsage = definitions.filter(
      (def) => def.localUsage && typeof def.localUsage.collect === 'function',
    );
    if (withLocalUsage.length === 0) return emptyStatsPayload();
    const nowMs = kit.nowOf(clock);
    const hasCustomDefs = Array.isArray(options.definitions);
    const hasCustomExecCli = typeof rawPorts.execCli === 'function';
    const currentUserDataDir = getUserDataDir();
    if (!hasCustomDefs && !hasCustomExecCli) {
      return statsWorker.runStatsWorker({ homeDir, userDataDir: currentUserDataDir, env, nowMs });
    }
    return statsWorker.collectAllStats({
      homeDir,
      userDataDir: currentUserDataDir,
      env,
      nowMs,
      execCli,
      definitions,
    });
  }

  const portable = createPortable({
    ctx,
    definitions,
    byId,
    settings,
    getProjectsRoot,
    getUserDataDir,
    getAppVersion,
    getHostname,
    readProjectRuntimesMap,
    readLaunchOptionsMap,
    readConfiguredDefaultRuntime,
    resolveGlobalInstructionPath,
    findOption,
    isOptionValueValid,
    optionKey,
    emit,
  });

  function collectIsolatedEnvVars() {
    const vars = new Set();
    for (const def of definitions) {
      const list = def.extensions && def.extensions.envVars;
      if (Array.isArray(list)) {
        for (const key of list) {
          if (typeof key === 'string' && key) vars.add(key);
        }
      }
    }
    return [...vars];
  }

  function compileSkillDriver(skillsSpec, resolvedHome, runtimeCtx) {
    if (!skillsSpec) return null;
    const globalFn = skillsSpec.globalRoot || skillsSpec.global;
    const projectFn = skillsSpec.projectRoot || skillsSpec.project;
    const globalRoot =
      typeof globalFn === 'function'
        ? globalFn(runtimeCtx)
        : typeof globalFn === 'string'
          ? path.resolve(globalFn)
          : null;
    const trustedHomes = [];
    if (resolvedHome) trustedHomes.push(path.resolve(resolvedHome));
    if (typeof skillsSpec.trustedHomes === 'function') {
      for (const h of skillsSpec.trustedHomes(runtimeCtx) || []) {
        if (h) trustedHomes.push(path.resolve(h));
      }
    }
    return {
      globalRoot,
      projectRoot: (projectPath) =>
        projectPath && typeof projectFn === 'function' ? projectFn(runtimeCtx, projectPath) : null,
      skipNames: Array.isArray(skillsSpec.skipNames) ? [...skillsSpec.skipNames] : [],
      sharedScopes: Array.isArray(skillsSpec.sharedScopes) ? [...skillsSpec.sharedScopes] : [],
      sharedLinkScopes: Array.isArray(skillsSpec.sharedLinkScopes)
        ? [...skillsSpec.sharedLinkScopes]
        : [],
      extraRoots:
        typeof skillsSpec.extraRoots === 'function'
          ? (opts) => skillsSpec.extraRoots(runtimeCtx, opts)
          : () => [],
      nativeToggle: Boolean(skillsSpec.nativeToggle),
      toggleDriver: skillsSpec.toggleDriver || null,
      matchByName: Boolean(skillsSpec.matchByName),
      configFiles:
        typeof skillsSpec.configFiles === 'function'
          ? (ancestors) => skillsSpec.configFiles(runtimeCtx, ancestors)
          : () => [],
      writeTarget:
        typeof skillsSpec.writeTarget === 'function'
          ? (projectPath, opts) => skillsSpec.writeTarget(runtimeCtx, projectPath, opts)
          : () => null,
      readInlineStatus:
        typeof skillsSpec.readInlineStatus === 'function'
          ? (name) => skillsSpec.readInlineStatus(runtimeCtx, name)
          : null,
      readSkillEnabled: skillsSpec.readSkillEnabled || null,
      applySkillEnabled: skillsSpec.applySkillEnabled || null,
      listNativeSkills:
        typeof skillsSpec.listNativeSkills === 'function'
          ? (opts) => skillsSpec.listNativeSkills(runtimeCtx, opts)
          : null,
      setSkillEnabled:
        typeof skillsSpec.setSkillEnabled === 'function'
          ? (opts) => skillsSpec.setSkillEnabled(runtimeCtx, opts)
          : null,
      trustedHomes,
    };
  }

  function compilePluginDriver(def, pluginsSpec, runtimeCtx) {
    if (!pluginsSpec) return null;
    const scopes = Array.isArray(pluginsSpec.scopes) ? [...pluginsSpec.scopes] : [];
    const installScopes = Array.isArray(pluginsSpec.installScopes)
      ? [...pluginsSpec.installScopes]
      : [...scopes];
    return {
      driver: pluginsSpec.driver || 'cli',
      bin: pluginsSpec.bin || def.bin,
      scopes,
      installScopes,
      installScopeError: pluginsSpec.installScopeError || null,
      requiresTrust: Boolean(pluginsSpec.requiresTrust),
      toggleSupported: Boolean(pluginsSpec.toggleSupported),
      installableWithoutCatalogue: Boolean(pluginsSpec.installableWithoutCatalogue),
      previewArgs: Array.isArray(pluginsSpec.previewArgs) ? [...pluginsSpec.previewArgs] : null,
      manifestFiles: Array.isArray(pluginsSpec.manifestFiles) ? [...pluginsSpec.manifestFiles] : [],
      roots:
        typeof pluginsSpec.roots === 'function'
          ? (scope, projectPath) => pluginsSpec.roots(runtimeCtx, scope, projectPath)
          : () => [],
      configSources:
        typeof pluginsSpec.configSources === 'function'
          ? (ancestors) => pluginsSpec.configSources(runtimeCtx, ancestors)
          : null,
      configDir:
        typeof pluginsSpec.configDir === 'function'
          ? () => pluginsSpec.configDir(runtimeCtx)
          : null,
      inlineEnvVar: pluginsSpec.inlineEnvVar || null,
      isSafeInventorySelector:
        typeof pluginsSpec.isSafeInventorySelector === 'function'
          ? (selector) => pluginsSpec.isSafeInventorySelector(selector)
          : null,
      nameFromSelector:
        typeof pluginsSpec.nameFromSelector === 'function'
          ? (selector) => pluginsSpec.nameFromSelector(selector)
          : null,
      validateSelector:
        typeof pluginsSpec.validateSelector === 'function'
          ? (selector, defaultValidate) => pluginsSpec.validateSelector(selector, defaultValidate)
          : null,
      list:
        typeof pluginsSpec.list === 'function'
          ? (helpers, scope) => pluginsSpec.list(runtimeCtx, helpers, scope)
          : null,
      preview:
        typeof pluginsSpec.preview === 'function'
          ? (helpers, args) => pluginsSpec.preview(runtimeCtx, helpers, args)
          : null,
      install:
        typeof pluginsSpec.install === 'function'
          ? (helpers, args) => pluginsSpec.install(runtimeCtx, helpers, args)
          : null,
      remove:
        typeof pluginsSpec.remove === 'function'
          ? (helpers, args) => pluginsSpec.remove(runtimeCtx, helpers, args)
          : null,
      setEnabled:
        typeof pluginsSpec.setEnabled === 'function'
          ? (helpers, args) => pluginsSpec.setEnabled(runtimeCtx, helpers, args)
          : null,
    };
  }

  function extensionContext(overrides = {}) {
    const effectiveHome = overrides.homeDir
      ? path.resolve(overrides.homeDir)
      : overrides.home
        ? path.resolve(overrides.home)
        : homeDir;
    const effectiveEnv = overrides.env ? { ...env, ...overrides.env } : env;
    const runtimeCtx =
      effectiveHome === homeDir && effectiveEnv === env
        ? ctx
        : { ...ctx, homeDir: effectiveHome, env: effectiveEnv };
    const installed = installedDefinitions();
    const installedIds = new Set(installed.map((d) => d.id));
    const drivers = definitions
      .filter((def) => Boolean(def.extensions))
      .map((def) => {
        const resolvedHome = resolveDefinitionHome(def, runtimeCtx);
        return {
          id: def.id,
          label: def.label,
          bin: def.bin,
          installed: installedIds.has(def.id),
          homeDir: resolvedHome,
          capabilities: capabilitiesOf(def),
          descriptor: descriptorOf(def, installedIds.has(def.id)),
          envVars: Array.isArray(def.extensions.envVars) ? [...def.extensions.envVars] : [],
          rpc: def.extensions.rpc
            ? {
                bin: def.extensions.rpc.bin || def.bin,
                args: Array.isArray(def.extensions.rpc.args) ? [...def.extensions.rpc.args] : [],
                label: def.extensions.rpc.label || def.label || def.id,
              }
            : null,
          pluginUnavailableWarning: def.extensions.pluginUnavailableWarning || null,
          skills: compileSkillDriver(def.extensions.skills, resolvedHome, runtimeCtx),
          plugins: compilePluginDriver(def, def.extensions.plugins, runtimeCtx),
        };
      });
    const driverMap = new Map(drivers.map((d) => [d.id, d]));

    const trustedHomes = new Set([effectiveHome]);
    for (const def of definitions) {
      const h = resolveDefinitionHome(def, runtimeCtx);
      if (h) trustedHomes.add(path.resolve(h));
    }
    for (const d of drivers) {
      if (d.skills && Array.isArray(d.skills.trustedHomes)) {
        for (const h of d.skills.trustedHomes) trustedHomes.add(path.resolve(h));
      }
    }

    return {
      homeDir: effectiveHome,
      env: effectiveEnv,
      installedAgents: installed.map((def) => descriptorOf(def, true)),
      descriptorById: (id) => {
        const def = byId.get(id);
        return def ? descriptorOf(def, installedIds.has(def.id)) : null;
      },
      drivers,
      driverById: (id) => driverMap.get(id) || null,
      homeDirOf: (id) => resolveDefinitionHome(byId.get(id), runtimeCtx),
      trustedHomeRoots: () => [...trustedHomes],
      isolatedEnvVars: collectIsolatedEnvVars(),
    };
  }

  const updateTracker = createUpdateTracker({
    ctx,
    clock,
    installedDefinitions,
    execUpgrade,
    getActiveSessionCounts,
    isAutoUpdateEnabled: () => settings.get('autoUpdateRuntimes') === true,
    emit,
  });

  function rendererBridge() {
    return {
      bootSnapshot,
      getState,
      selectRuntime,
      setDefaultRuntime,
      setLaunchOption,
      listSessions,
      reconcileSessions,
      getQuota,
      getStats,
      getUpdateState: updateTracker.getState,
      checkUpdates: updateTracker.checkUpdates,
      updateRuntime: updateTracker.updateRuntime,
      updateAllRuntimes: updateTracker.updateAllRuntimes,
      onChanged(listener) {
        listeners.add(listener);
        reconcileConfigWatchers();
        return () => listeners.delete(listener);
      },
    };
  }

  function dispose() {
    clearConfigWatchers();
    screenDigests.clear();
    listeners.clear();
    choiceCache.clear();
    quotaCache.clear();
    updateTracker.clear();
  }

  return {
    bootstrapPath,
    resolveLaunch,
    watchActiveRuntime: reconcileConfigWatchers,
    classifyScreen,
    pruneScreenState,
    instructions,
    protectedSyncPaths,
    listSessions,
    reconcileSessions,
    lookupSessionTitles,
    readTranscript,
    extractTranscriptLinks,
    getQuota,
    getStats,
    getUpdateState: updateTracker.getState,
    checkUpdates: updateTracker.checkUpdates,
    refreshActiveSessions: updateTracker.refreshActiveSessions,
    onSessionsChanged: updateTracker.onSessionsChanged,
    setAutoUpdateEnabled: updateTracker.setAutoUpdateEnabled,
    updateRuntime: updateTracker.updateRuntime,
    updateAllRuntimes: updateTracker.updateAllRuntimes,
    whenUpdatesIdle: updateTracker.whenIdle,
    resolveUpgradeCommand: (runtimeId) =>
      resolveUpgradeCommandFor(runtimeId, { byId, isInstalled, ctx }),
    resolveUpgradeTerminalCommand: (runtimeId) =>
      resolveUpgradeTerminalCommandFor(runtimeId, { byId, isInstalled, ctx }),
    portable,
    extensionContext,
    onPath: (bin) => kit.onPath(bin, env.PATH),
    homeDirOf: (runtimeId) => resolveDefinitionHome(byId.get(runtimeId), ctx),
    globalInstructionPathOf: (runtimeId) => resolveGlobalInstructionPath(byId.get(runtimeId), ctx),
    rendererBridge,
    dispose,
  };
}

module.exports = { createAgentRuntimes, kit, DEFAULT_DEFINITIONS };
