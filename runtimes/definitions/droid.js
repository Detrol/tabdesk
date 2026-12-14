const path = require('path');
const kit = require('../kit');

const AUTONOMY_LEVELS = ['low', 'medium', 'high'];
const AUTONOMY_FALLBACK = 'medium';
const AUTONOMY_CHOICES = [kit.DEFAULT_CHOICE, ...AUTONOMY_LEVELS.map((id) => kit.optionChoice(id))];

function homeDir(ctx) {
  return path.join(path.resolve(ctx.homeDir), '.factory');
}

function settingsFile(ctx) {
  return path.join(homeDir(ctx), 'settings.json');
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
