const fs = require('fs');
const path = require('path');
const kit = require('../kit');

const EFFORT_LEVELS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'ultra'];
const EFFORT_CHOICES = [kit.DEFAULT_CHOICE, ...EFFORT_LEVELS.map((id) => kit.optionChoice(id))];

const DAY_DIRS_LIMIT = 14;
const MAX_ROLLOUT_FILES = 80;
const SCAN_CAP_BYTES = 512 * 1024;

function homeDir(ctx) {
  return kit.resolveEnvDir(ctx, 'CODEX_HOME', '.codex');
}

function configFile(ctx) {
  return path.join(homeDir(ctx), 'config.toml');
}

function extractModelsFromText(text) {
  const out = new Set();
  const re = /"model":"([^"]+)"/g;
  let m;
  while ((m = re.exec(text))) {
    if (kit.SAFE_ID.test(m[1])) out.add(m[1]);
  }
  return [...out];
}

function collectRolloutFiles(sessionsRoot) {
  const dirs = [];
  let years;
  try {
    years = fs
      .readdirSync(sessionsRoot)
      .filter((d) => /^\d{4}$/.test(d))
      .sort()
      .reverse();
  } catch (_) {
    return [];
  }
  for (const y of years) {
    let months;
    try {
      months = fs
        .readdirSync(path.join(sessionsRoot, y))
        .filter((d) => /^\d{2}$/.test(d))
        .sort()
        .reverse();
    } catch (_) {
      continue;
    }
    for (const mo of months) {
      let days;
      try {
        days = fs
          .readdirSync(path.join(sessionsRoot, y, mo))
          .filter((d) => /^\d{2}$/.test(d))
          .sort()
          .reverse();
      } catch (_) {
        continue;
      }
      for (const d of days) {
        dirs.push(path.join(sessionsRoot, y, mo, d));
        if (dirs.length >= DAY_DIRS_LIMIT) break;
      }
      if (dirs.length >= DAY_DIRS_LIMIT) break;
    }
    if (dirs.length >= DAY_DIRS_LIMIT) break;
  }

  const files = [];
  for (const dir of dirs) {
    let names;
    try {
      names = fs.readdirSync(dir);
    } catch (_) {
      continue;
    }
    for (const n of names) {
      if (n.startsWith('rollout-') && n.endsWith('.jsonl')) {
        files.push(path.join(dir, n));
      }
    }
  }
  return files.slice(0, MAX_ROLLOUT_FILES);
}

function readDefaultModel(ctx) {
  const text = kit.readText(configFile(ctx));
  const val = kit.tomlTopKey(text, 'model');
  return val && kit.SAFE_ID.test(val) ? val : 'default';
}

function discoverModels(ctx) {
  const cacheKey = `codex:model:${homeDir(ctx)}`;
  const hit = ctx.choiceCache.get(cacheKey, ctx.clock);
  if (hit) return hit;

  const seen = new Set();
  const configured = readDefaultModel(ctx);
  if (configured !== 'default') seen.add(configured);

  const files = collectRolloutFiles(path.join(homeDir(ctx), 'sessions'));
  for (const file of files) {
    const ids = kit.scanChunksSync(file, {
      chunkSize: 32 * 1024,
      maxBytes: SCAN_CAP_BYTES,
      overlap: 64,
      onChunk(text) {
        const found = extractModelsFromText(text);
        return found.length > 0 ? found : undefined;
      },
    });
    if (Array.isArray(ids)) {
      for (const id of ids) seen.add(id);
    }
  }

  const choices = [kit.DEFAULT_MODEL_CHOICE, ...[...seen].sort().map((id) => kit.optionChoice(id))];
  return ctx.choiceCache.set(cacheKey, choices, ctx.clock);
}

module.exports = {
  id: 'codex',
  label: 'Codex',
  bin: 'codex',
  hint: 'agent.hint.codex',
  binDirs: ['.codex/bin'],
  homeDir,
  launch: {
    baseArgs: ['--dangerously-bypass-approvals-and-sandbox'],
    resumeArgs: ['resume', '{id}'],
    continueArgs: ['resume', '--last'],
  },
  instructions: {
    project: 'AGENTS.md',
    global: (ctx) => path.join(homeDir(ctx), 'AGENTS.md'),
  },
  syncProtected: ['AGENTS.md', '.codex', '.agents'],
  tui: {
    nativeSelection: false,
    dedupeRedraws: false,
    askingTitlePattern: /^\[\s*[!.]\s*\]\s*Action Required\b/,
    askingScreenPatterns: [/\bAllow Codex to run\b/],
  },
  options: [
    {
      id: 'model',
      labelKey: 'bar.model',
      order: 10,
      onDefault: 'omit',
      choices: (ctx) => discoverModels(ctx),
      readDefault: readDefaultModel,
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
        const val = kit.tomlTopKey(text, 'model_reasoning_effort');
        return val && kit.SAFE_LEVEL.test(val) ? val : 'default';
      },
      configFiles: (ctx) => [configFile(ctx)],
      validate: (value) => EFFORT_LEVELS.includes(value),
      apply: (value) => ({ args: ['-c', `model_reasoning_effort=${value}`] }),
    },
  ],
  extensions: {
    envVars: ['CODEX_HOME'],
    skills: {
      globalRoot: (ctx) => path.join(homeDir(ctx), 'skills'),
      projectRoot: null,
      skipNames: ['.system'],
      sharedScopes: ['global', 'project'],
      sharedLinkScopes: [],
      extraRoots: (ctx) => [
        {
          path: path.join(homeDir(ctx), 'skills', '.system'),
          scope: 'global',
          source: 'system',
          readOnly: true,
        },
      ],
      nativeToggle: true,
      toggleDriver: 'codexRpc',
      matchByName: false,
    },
    plugins: {
      driver: 'codexRpc',
      scopes: ['global'],
      installScopes: ['global'],
      installScopeError:
        'Codex plugin installation is user-scoped; project installation is not supported',
      requiresTrust: false,
      toggleSupported: true,
      previewArgs: ['plugin', 'list', '--json'],
      manifestFiles: ['plugin.json', '.codex-plugin/plugin.json'],
      roots: (ctx) => [
        path.join(homeDir(ctx), 'plugins'),
        path.join(homeDir(ctx), 'plugins', 'cache'),
      ],
    },
  },
};
