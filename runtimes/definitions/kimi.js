const path = require('path');
const kit = require('../kit');

const EFFORT_LEVELS = ['low', 'high', 'max'];
const EFFORT_CHOICES = [kit.DEFAULT_CHOICE, ...EFFORT_LEVELS.map((id) => kit.optionChoice(id))];

function homeDir(ctx) {
  return kit.resolveEnvDir(ctx, 'KIMI_CODE_HOME', '.kimi-code');
}

function configFile(ctx) {
  return path.join(homeDir(ctx), 'config.toml');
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
