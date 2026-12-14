const fs = require('fs');
const path = require('path');
const toml = require('smol-toml');
const kit = require('../kit');
const quotaKit = require('../quota-kit');

function readTomlConfig(file) {
  const text = kit.readText(file);
  if (text == null || !text.trim()) return {};
  return toml.parse(text);
}

const EFFORT_LEVELS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const EFFORT_CHOICES = [kit.DEFAULT_CHOICE, ...EFFORT_LEVELS.map((id) => kit.optionChoice(id))];

function homeDir(ctx) {
  return kit.resolveEnvDir(ctx, 'GROK_HOME', '.grok');
}

function configFile(ctx) {
  return path.join(homeDir(ctx), 'config.toml');
}

async function discoverModels(ctx) {
  const cacheKey = `grok:model:${homeDir(ctx)}`;
  const hit = ctx.choiceCache.get(cacheKey, ctx.clock);
  if (hit) return hit;

  const res = await ctx.execCli('grok', ['models'], { timeout: 8000 });
  const models =
    res.ok && res.stdout ? kit.parseBulletModels(res.stdout).map((id) => kit.optionChoice(id)) : [];
  const choices = [kit.DEFAULT_MODEL_CHOICE, ...models];
  return ctx.choiceCache.set(cacheKey, choices, ctx.clock);
}

async function parseGrokUpdatesUsage(file, dayKey) {
  const days = {};
  let activeRole = null;
  let assistantTurns = 0;

  await quotaKit.streamJsonLines(file, (line) => {
    if (!line.startsWith('{')) return;
    let rec;
    try {
      rec = JSON.parse(line);
    } catch (_) {
      return;
    }
    const update = rec && rec.params && rec.params.update;
    if (!update || typeof update !== 'object') return;
    if (update.sessionUpdate === 'agent_message_chunk') {
      if (activeRole !== 'assistant') {
        activeRole = 'assistant';
        assistantTurns += 1;
      }
    } else if (
      update.sessionUpdate === 'user_message_chunk' ||
      update.sessionUpdate === 'tool_call'
    ) {
      activeRole = update.sessionUpdate === 'user_message_chunk' ? 'user' : null;
    }
  });

  if (dayKey) {
    quotaKit.addDayBucket(days, dayKey, 0, assistantTurns, 1);
  }
  return days;
}

async function collectGrokLocalUsage(ctx, fileCache) {
  const sessionsDir = path.join(homeDir(ctx), 'sessions');
  const summaryFiles = quotaKit.walkFiles(sessionsDir, (_full, name) => name === 'summary.json');
  const combined = {};
  const fallbackMs = kit.nowOf(ctx.clock);

  for (const summaryFile of summaryFiles) {
    const summary = kit.readJson(summaryFile);
    if (!summary || typeof summary !== 'object') continue;
    if (summary.session_kind === 'subagent') continue;

    let sumStat = null;
    try {
      sumStat = fs.statSync(summaryFile);
    } catch (_) {
      sumStat = null;
    }
    const ts = quotaKit.normalizeTimestampMs(
      summary.updated_at || summary.last_active_at || summary.created_at,
      (sumStat && sumStat.mtimeMs) || fallbackMs,
    );
    const dayKey = quotaKit.localDay(ts);
    const updatesFile = path.join(path.dirname(summaryFile), 'updates.jsonl');

    let upStat = null;
    try {
      upStat = fs.statSync(updatesFile);
    } catch (_) {
      upStat = null;
    }
    if (upStat && upStat.isFile()) {
      const days = await fileCache.read(updatesFile, upStat, () =>
        parseGrokUpdatesUsage(updatesFile, dayKey),
      );
      quotaKit.mergeDayMaps(combined, days);
    } else if (dayKey) {
      quotaKit.addDayBucket(combined, dayKey, 0, 0, 1);
    }
  }
  return combined;
}

module.exports = {
  id: 'grok',
  label: 'Grok',
  bin: 'grok',
  hint: 'agent.hint.grok',
  binDirs: ['.grok/bin'],
  homeDir,
  launch: {
    baseArgs: ['--permission-mode', 'auto'],
    resumeArgs: ['--resume', '{id}'],
    continueArgs: ['--continue'],
  },
  instructions: {
    project: 'AGENTS.md',
    global: (ctx) => path.join(homeDir(ctx), 'AGENTS.md'),
  },
  memory: {
    globalDir: (ctx) => path.join(homeDir(ctx), 'memory'),
  },
  syncProtected: ['AGENTS.md', '.grok', '.agents'],
  tui: {
    nativeSelection: true,
    dedupeRedraws: false,
  },
  localUsage: {
    collect: collectGrokLocalUsage,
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
        const val = kit.tomlTableKey(text, 'models', 'default');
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
        const val = kit.tomlTableKey(text, 'models', 'default_reasoning_effort');
        return val && EFFORT_LEVELS.includes(val) ? val : 'default';
      },
      configFiles: (ctx) => [configFile(ctx)],
      validate: (value) => EFFORT_LEVELS.includes(value),
      apply: (value) => ({ args: ['--reasoning-effort', value] }),
    },
  ],
  extensions: {
    envVars: ['GROK_HOME'],
    skills: {
      globalRoot: (ctx) => path.join(homeDir(ctx), 'skills'),
      projectRoot: (_ctx, projectPath) => path.join(projectPath, '.grok', 'skills'),
      sharedScopes: ['global', 'project'],
      sharedLinkScopes: [],
      extraRoots(ctx, { projectAncestors = [], homeDirOf, readToml, warn } = {}) {
        const roots = [];
        const claudeHome = typeof homeDirOf === 'function' ? homeDirOf('claude') : null;
        if (claudeHome) {
          roots.push({
            path: path.join(claudeHome, 'skills'),
            scope: 'global',
            source: 'claude',
          });
        }
        for (const base of projectAncestors) {
          roots.push({
            path: path.join(base, '.claude', 'skills'),
            scope: 'project',
            source: 'claude',
          });
        }
        try {
          const tomlFile = configFile(ctx);
          const parsed =
            typeof readToml === 'function' ? readToml(tomlFile) : readTomlConfig(tomlFile);
          const extra = parsed && parsed.skills && parsed.skills.paths;
          if (Array.isArray(extra)) {
            const home = path.resolve(ctx.homeDir);
            for (const value of extra) {
              if (typeof value !== 'string' || !value.trim()) continue;
              const expanded = value.replace(/^~(?=$|[\\/])/, home);
              const resolved = path.resolve(expanded);
              const isSkillFile = path.basename(resolved) === 'SKILL.md';
              roots.push({
                path: isSkillFile ? path.dirname(resolved) : resolved,
                scope: 'global',
                source: 'grok',
                managed: false,
                extra: true,
                skillFile: isSkillFile ? resolved : null,
              });
            }
          }
        } catch (error) {
          if (typeof warn === 'function') {
            warn(`Grok skill paths were not read: ${error.message}`);
          }
        }
        return roots;
      },
      nativeToggle: false,
    },
    plugins: {
      driver: 'cli',
      scopes: ['global', 'project'],
      installScopes: ['global'],
      installScopeError: 'Grok installs are user-scoped; project installation is not supported',
      requiresTrust: true,
      toggleSupported: true,
      previewArgs: ['plugin', 'list', '--available', '--json'],
      manifestFiles: ['.grok-plugin/plugin.json', '.claude-plugin/plugin.json', 'plugin.json'],
      roots: (ctx, scope, projectPath) =>
        scope === 'global'
          ? [
              path.join(homeDir(ctx), 'plugins'),
              path.join(homeDir(ctx), 'installed-plugins'),
              path.join(path.resolve(ctx.homeDir), '.claude', 'plugins'),
            ]
          : projectPath
            ? [
                path.join(projectPath, '.grok', 'plugins'),
                path.join(projectPath, '.claude', 'plugins'),
              ]
            : [],
    },
  },
};
