const fs = require('fs');
const path = require('path');
const jsonc = require('jsonc-parser');
const kit = require('../kit');

function xdgConfigDir(ctx) {
  const xdgConfig = kit.resolveEnvDir(ctx, 'XDG_CONFIG_HOME', '.config');
  return path.join(xdgConfig, 'opencode');
}

function openCodeConfigSources(ctx, ancestors = []) {
  const result = [];
  const add = (directory, scope) => {
    for (const name of ['opencode.json', 'opencode.jsonc']) {
      result.push({ path: path.join(directory, name), scope });
    }
  };
  add(xdgConfigDir(ctx), 'global');
  const custom =
    ctx && ctx.env && typeof ctx.env.OPENCODE_CONFIG === 'string'
      ? ctx.env.OPENCODE_CONFIG.trim()
      : '';
  if (custom) result.push({ path: kit.expandHome(ctx.homeDir, custom), scope: 'global' });
  for (const base of ancestors) add(base, 'project');
  for (const base of ancestors) add(path.join(base, '.opencode'), 'project');
  const customDir =
    ctx && ctx.env && typeof ctx.env.OPENCODE_CONFIG_DIR === 'string'
      ? ctx.env.OPENCODE_CONFIG_DIR.trim()
      : '';
  if (customDir) add(configDir(ctx), 'global');
  return result.filter(
    (entry, index) => result.findIndex((other) => other.path === entry.path) === index,
  );
}

function wildcardMatch(pattern, value) {
  let source = '^';
  for (const char of pattern) {
    if (char === '*') source += '.*';
    else if (char === '?') source += '.';
    else source += char.replace(/[|\\{}()[\]^$+?.]/g, '\\$&');
  }
  return new RegExp(`${source}$`).test(value);
}

function openCodeSkillRule(config, name) {
  const value = config && config.permission && config.permission.skill;
  if (typeof value === 'string') return { matched: true, value };
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    let rule = { matched: false };
    for (const [pattern, permission] of Object.entries(value)) {
      if (wildcardMatch(pattern, name)) rule = { matched: true, value: permission };
    }
    return rule;
  }
  return { matched: false };
}

function parseInlineConfig(ctx) {
  const content =
    ctx && ctx.env && typeof ctx.env.OPENCODE_CONFIG_CONTENT === 'string'
      ? ctx.env.OPENCODE_CONFIG_CONTENT
      : '';
  if (!content.trim()) return { config: null };
  const errors = [];
  const config = jsonc.parse(content, errors, { allowTrailingComma: true });
  if (errors.length || !config || typeof config !== 'object' || Array.isArray(config)) {
    return { config: null, error: 'OPENCODE_CONFIG_CONTENT is invalid' };
  }
  return { config };
}

function inlineSkillStatus(ctx, name) {
  const inline = parseInlineConfig(ctx);
  if (inline.error) return { blocked: true, enabled: null, reason: inline.error };
  if (!inline.config) return null;
  const rule = openCodeSkillRule(inline.config, name);
  if (!rule.matched) return null;
  if (rule.value === 'deny') {
    return {
      blocked: true,
      enabled: false,
      reason: 'OPENCODE_CONFIG_CONTENT overrides this skill permission',
    };
  }
  if (['allow', 'ask'].includes(rule.value)) {
    return {
      blocked: true,
      enabled: true,
      reason: 'OPENCODE_CONFIG_CONTENT overrides this skill permission',
    };
  }
  return {
    blocked: true,
    enabled: null,
    reason: 'OPENCODE_CONFIG_CONTENT has an unsupported skill permission',
  };
}

function configDir(ctx) {
  const explicitDir = ctx && ctx.env && ctx.env.OPENCODE_CONFIG_DIR;
  if (typeof explicitDir === 'string' && explicitDir.trim()) {
    return kit.expandHome(ctx.homeDir, explicitDir);
  }
  const xdgConfig = kit.resolveEnvDir(ctx, 'XDG_CONFIG_HOME', '.config');
  return path.join(xdgConfig, 'opencode');
}

function configFile(ctx) {
  const explicit = ctx && ctx.env && ctx.env.OPENCODE_CONFIG;
  if (typeof explicit === 'string' && explicit.trim()) {
    return kit.expandHome(ctx.homeDir, explicit);
  }
  return path.join(configDir(ctx), 'opencode.json');
}

function dataDir(ctx) {
  const xdgData = kit.resolveEnvDir(ctx, 'XDG_DATA_HOME', '.local', 'share');
  return path.join(xdgData, 'opencode');
}

async function discoverModels(ctx) {
  const cacheKey = `opencode:model:${configDir(ctx)}`;
  const hit = ctx.choiceCache.get(cacheKey, ctx.clock);
  if (hit) return hit;

  const res = await ctx.execCli('opencode', ['models'], { timeout: 8000 });
  const models =
    res.ok && res.stdout
      ? String(res.stdout)
          .split('\n')
          .map((line) => line.trim())
          .filter((line) => line && kit.SAFE_ID.test(line))
          .map((id) => kit.optionChoice(id))
      : [];
  const choices = [kit.DEFAULT_MODEL_CHOICE, ...models];
  return ctx.choiceCache.set(cacheKey, choices, ctx.clock);
}

module.exports = {
  id: 'opencode',
  label: 'opencode',
  bin: 'opencode',
  hint: 'agent.hint.opencode',
  binDirs: ['.opencode/bin'],
  homeDir: configDir,
  dataDir,
  launch: {
    baseArgs: ['--auto'],
    resumeArgs: ['--session', '{id}'],
    continueArgs: ['--continue'],
  },
  instructions: {
    project: 'AGENTS.md',
    global: (ctx) => path.join(configDir(ctx), 'AGENTS.md'),
  },
  syncProtected: ['AGENTS.md', '.opencode', '.agents', 'opencode.json', 'opencode.jsonc'],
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
        const data = kit.readJson(configFile(ctx));
        const name = data && data.model;
        return typeof name === 'string' && kit.SAFE_ID.test(name) ? name : 'default';
      },
      configFiles: (ctx) => [configFile(ctx)],
      validate: (value) => typeof value === 'string' && kit.SAFE_ID.test(value),
      apply: (value) => ({ args: ['--model', value] }),
    },
  ],
  extensions: {
    envVars: [
      'XDG_CONFIG_HOME',
      'OPENCODE_CONFIG',
      'OPENCODE_CONFIG_DIR',
      'OPENCODE_CONFIG_CONTENT',
    ],
    skills: {
      globalRoot: (ctx) => path.join(xdgConfigDir(ctx), 'skills'),
      projectRoot: (_ctx, projectPath) => path.join(projectPath, '.opencode', 'skills'),
      trustedHomes: (ctx) => [xdgConfigDir(ctx), configDir(ctx)],
      sharedScopes: ['global', 'project'],
      sharedLinkScopes: [],
      extraRoots(_ctx, { projectAncestors = [], homeDirOf } = {}) {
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
        return roots;
      },
      nativeToggle: true,
      toggleDriver: 'config',
      matchByName: true,
      configFiles: (ctx, ancestors = []) =>
        openCodeConfigSources(ctx, ancestors).map((entry) => entry.path),
      writeTarget(ctx, projectPath, { projectAncestors = [] } = {}) {
        const sources = openCodeConfigSources(ctx, projectAncestors);
        const customDirectory =
          ctx && ctx.env && typeof ctx.env.OPENCODE_CONFIG_DIR === 'string'
            ? ctx.env.OPENCODE_CONFIG_DIR.trim()
            : '';
        const customFile =
          ctx && ctx.env && typeof ctx.env.OPENCODE_CONFIG === 'string'
            ? ctx.env.OPENCODE_CONFIG.trim()
            : '';
        const basePath = customDirectory
          ? path.join(configDir(ctx), 'opencode.json')
          : projectPath
            ? path.join(path.resolve(projectPath), 'opencode.json')
            : customFile
              ? kit.expandHome(ctx.homeDir, customFile)
              : path.join(configDir(ctx), 'opencode.json');
        const baseIndex = sources.findIndex((entry) => entry.path === basePath);
        const candidates = (baseIndex < 0 ? sources : sources.slice(baseIndex)).filter((entry) => {
          try {
            return fs.statSync(entry.path).isFile();
          } catch (_) {
            return false;
          }
        });
        return candidates.at(-1)?.path || basePath;
      },
      readInlineStatus: inlineSkillStatus,
      readSkillEnabled(config, name) {
        const rule = openCodeSkillRule(config, name);
        const permission = rule.matched && typeof rule.value === 'string' ? rule.value : undefined;
        if (permission === 'deny') return false;
        if (['allow', 'ask'].includes(permission)) return true;
        if (permission !== undefined) return null;
        return undefined;
      },
      applySkillEnabled(config, name, enabled) {
        config.permission ||= {};
        if (
          !config.permission ||
          Array.isArray(config.permission) ||
          typeof config.permission !== 'object'
        ) {
          throw new Error('Invalid OpenCode permission setting');
        }
        const current = config.permission.skill;
        if (typeof current === 'string') config.permission.skill = { '*': current };
        else if (current === undefined) config.permission.skill = {};
        else if (!current || Array.isArray(current) || typeof current !== 'object') {
          throw new Error('Invalid OpenCode skill permission setting');
        }
        delete config.permission.skill[name];
        config.permission.skill[name] = enabled ? 'allow' : 'deny';
        return config;
      },
    },
    plugins: {
      driver: 'cli',
      scopes: ['global', 'project'],
      installScopes: ['global', 'project'],
      requiresTrust: false,
      toggleSupported: false,
      installableWithoutCatalogue: true,
      previewArgs: null,
      manifestFiles: ['plugin.json'],
      roots: (ctx, scope, projectPath) =>
        scope === 'global'
          ? [path.join(configDir(ctx), 'plugins')]
          : projectPath
            ? [path.join(projectPath, '.opencode', 'plugins')]
            : [],
      configSources: openCodeConfigSources,
      configDir,
      inlineEnvVar: 'OPENCODE_CONFIG_CONTENT',
    },
  },
};
