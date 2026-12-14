const path = require('path');
const kit = require('../kit');

const MODELS = [
  kit.DEFAULT_MODEL_CHOICE,
  kit.optionChoice('opus', 'Opus', 'model.hint.opus'),
  kit.optionChoice('opus[1m]', 'Opus 1M', 'model.hint.opus1m'),
  kit.optionChoice('sonnet', 'Sonnet', 'model.hint.sonnet'),
  kit.optionChoice('sonnet[1m]', 'Sonnet 1M', 'model.hint.sonnet1m'),
  kit.optionChoice('haiku', 'Haiku', 'model.hint.haiku'),
  kit.optionChoice('fable', 'Fable', 'model.hint.fable'),
];

const EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max', 'ultracode'];
const EFFORT_CHOICES = [
  kit.DEFAULT_CHOICE,
  ...EFFORT_LEVELS.map((id) =>
    kit.optionChoice(id, id, id === 'ultracode' ? 'bar.effort.hint.ultracode' : null),
  ),
];

function homeDir(ctx) {
  return kit.resolveEnvDir(ctx, 'CLAUDE_CONFIG_DIR', '.claude');
}

function settingsFile(ctx) {
  return path.join(homeDir(ctx), 'settings.json');
}

module.exports = {
  id: 'claude',
  label: 'Claude Code',
  bin: 'claude',
  hint: 'agent.hint.claude',
  homeDir,
  launch: {
    baseArgs: ['--dangerously-skip-permissions'],
    resumeArgs: ['--resume', '{id}'],
    continueArgs: ['--continue'],
  },
  instructions: {
    project: 'CLAUDE.md',
    global: (ctx) => path.join(homeDir(ctx), 'CLAUDE.md'),
  },
  syncProtected: ['CLAUDE.md', '.claude'],
  tui: {
    nativeSelection: true,
    dedupeRedraws: false,
    askingScreenPatterns: [/\bReady to code\?/],
  },
  options: [
    {
      id: 'model',
      labelKey: 'bar.model',
      order: 10,
      onDefault: 'omit',
      choices: () => MODELS,
      readDefault(ctx) {
        const data = kit.readJson(settingsFile(ctx));
        return data && typeof data.model === 'string' && data.model ? data.model : 'default';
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
        const lvl = data && data.effortLevel;
        return typeof lvl === 'string' && kit.SAFE_LEVEL.test(lvl) ? lvl : 'default';
      },
      configFiles: (ctx) => [settingsFile(ctx)],
      validate: (value) => EFFORT_LEVELS.includes(value),
      apply: (value) => ({ args: ['--effort', value] }),
    },
  ],
  extensions: {
    envVars: ['CLAUDE_CONFIG_DIR'],
    skills: {
      globalRoot: (ctx) => path.join(homeDir(ctx), 'skills'),
      projectRoot: (_ctx, projectPath) => path.join(projectPath, '.claude', 'skills'),
      sharedScopes: [],
      sharedLinkScopes: ['global', 'project'],
      nativeToggle: true,
      toggleDriver: 'config',
      matchByName: true,
      configFiles(ctx, ancestors = []) {
        const files = [settingsFile(ctx)];
        for (const base of ancestors) {
          files.push(
            path.join(base, '.claude', 'settings.json'),
            path.join(base, '.claude', 'settings.local.json'),
          );
        }
        return files;
      },
      writeTarget(ctx, projectPath) {
        return projectPath
          ? path.join(projectPath, '.claude', 'settings.local.json')
          : settingsFile(ctx);
      },
      readSkillEnabled(config, name) {
        const override = config && config.skillOverrides && config.skillOverrides[name];
        if (['on', 'off', 'name-only', 'user-invocable-only'].includes(override)) {
          return override !== 'off';
        }
        return undefined;
      },
      applySkillEnabled(config, name, enabled) {
        config.skillOverrides ||= {};
        if (
          !config.skillOverrides ||
          Array.isArray(config.skillOverrides) ||
          typeof config.skillOverrides !== 'object'
        ) {
          throw new Error('Invalid Claude skillOverrides setting');
        }
        config.skillOverrides[name] = enabled ? 'on' : 'off';
        return config;
      },
    },
    plugins: {
      driver: 'cli',
      scopes: ['global', 'project'],
      installScopes: ['global', 'project'],
      requiresTrust: false,
      toggleSupported: true,
      previewArgs: ['plugin', 'list', '--available', '--json'],
      manifestFiles: ['.claude-plugin/plugin.json', 'plugin.json'],
      roots: (ctx, scope, projectPath) =>
        scope === 'global'
          ? [path.join(homeDir(ctx), 'plugins')]
          : projectPath
            ? [path.join(projectPath, '.claude', 'plugins')]
            : [],
    },
  },
};
