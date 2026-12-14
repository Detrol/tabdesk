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
};
