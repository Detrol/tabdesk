const path = require('path');
const kit = require('../kit');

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
};
