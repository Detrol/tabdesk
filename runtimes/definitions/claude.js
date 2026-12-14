const fs = require('fs');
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
  memory: {
    slugFor: kit.slugify,
    projectDir: (ctx, projectPath) =>
      path.join(homeDir(ctx), 'projects', kit.slugify(projectPath), 'memory'),
    listOrphans(ctx, claimedProjectPaths) {
      const projectsDir = path.join(homeDir(ctx), 'projects');
      const claimed = new Set((claimedProjectPaths || []).map((p) => kit.slugify(p)));
      const homeSlug = kit.slugify(ctx.homeDir);
      let entries = [];
      try {
        entries = fs.readdirSync(projectsDir, { withFileTypes: true });
      } catch (_) {
        return [];
      }
      const out = [];
      for (const entry of entries) {
        if (!entry.isDirectory() || claimed.has(entry.name)) continue;
        out.push({
          slug: entry.name,
          dir: path.join(projectsDir, entry.name, 'memory'),
          anchored: entry.name.startsWith(homeSlug),
        });
      }
      return out;
    },
    resolveOrphan(ctx, { slug, sourceHome }) {
      const srcSlug = kit.slugify(sourceHome || '');
      const rawSlug = String(slug || '');
      if (!srcSlug || !rawSlug.startsWith(srcSlug)) return null;
      const localSlug = kit.slugify(ctx.homeDir) + kit.slugify(rawSlug.slice(srcSlug.length));
      return {
        slug: localSlug,
        dir: path.join(homeDir(ctx), 'projects', localSlug, 'memory'),
      };
    },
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
};
