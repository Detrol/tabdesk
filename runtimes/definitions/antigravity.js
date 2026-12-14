const path = require('path');
const kit = require('../kit');

const EFFORT_LEVELS = ['none', 'low', 'medium', 'high', 'xhigh', 'max'];
const EFFORT_CHOICES = [kit.DEFAULT_CHOICE, ...EFFORT_LEVELS.map((id) => kit.optionChoice(id))];

function homeDir(ctx) {
  return kit.resolveEnvDir(ctx, 'AGY_HOME', '.gemini', 'antigravity-cli');
}

function settingsFile(ctx) {
  return path.join(homeDir(ctx), 'settings.json');
}

async function discoverModels(ctx) {
  const cacheKey = `antigravity:model:${homeDir(ctx)}`;
  const hit = ctx.choiceCache.get(cacheKey, ctx.clock);
  if (hit) return hit;

  const res = await ctx.execCli('agy', ['models'], { timeout: 8000 });
  const parsed = res.ok && res.stdout ? kit.parseTsvModels(res.stdout) : [];
  const choices = [kit.DEFAULT_MODEL_CHOICE, ...parsed];
  return ctx.choiceCache.set(cacheKey, choices, ctx.clock);
}

module.exports = {
  id: 'antigravity',
  label: 'Antigravity CLI',
  bin: 'agy',
  hint: 'agent.hint.antigravity',
  homeDir,
  launch: {
    baseArgs: ['--dangerously-skip-permissions'],
    resumeArgs: ['--conversation', '{id}'],
    continueArgs: ['--continue'],
  },
  instructions: {
    project: 'AGENTS.md',
    global: (ctx) => path.join(path.resolve(ctx.homeDir), '.gemini', 'GEMINI.md'),
  },
  syncProtected: ['AGENTS.md', '.gemini', '.agent', '.agents'],
  tui: {
    nativeSelection: true,
    dedupeRedraws: true,
  },
  options: [
    {
      id: 'model',
      labelKey: 'bar.model',
      order: 10,
      onDefault: 'omit',
      choices: discoverModels,
      readDefault(ctx) {
        const data = kit.readJson(settingsFile(ctx));
        const raw = data && typeof data.model === 'string' ? data.model.trim() : '';
        return raw || 'default';
      },
      configFiles: (ctx) => [settingsFile(ctx)],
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
        const data = kit.readJson(settingsFile(ctx));
        const lvl = data && (data.effort || data.reasoningEffort);
        return typeof lvl === 'string' && EFFORT_LEVELS.includes(lvl) ? lvl : 'default';
      },
      configFiles: (ctx) => [settingsFile(ctx)],
      validate: (value) => EFFORT_LEVELS.includes(value),
      apply: (value) => ({ args: ['--effort', value] }),
    },
  ],
  extensions: {
    envVars: ['AGY_HOME'],
    skills: {
      globalRoot: (ctx) => path.join(homeDir(ctx), 'skills'),
      projectRoot: (_ctx, projectPath) => path.join(projectPath, '.agent', 'skills'),
      sharedScopes: ['project'],
      sharedLinkScopes: ['global'],
      nativeToggle: false,
    },
    plugins: {
      driver: 'cli',
      scopes: ['global'],
      installScopes: ['global'],
      installScopeError: 'Antigravity plugins are user-scoped',
      requiresTrust: false,
      toggleSupported: true,
      installableWithoutCatalogue: true,
      previewArgs: null,
      manifestFiles: ['plugin.json'],
      roots: (ctx) => [path.join(homeDir(ctx), 'plugins')],
    },
  },
};
