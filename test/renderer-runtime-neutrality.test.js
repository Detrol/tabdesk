const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const RENDERER_DIR = path.join(ROOT, 'renderer');

const RUNTIME_IDS = [
  'claude',
  'codex',
  'antigravity',
  'opencode',
  'kimi',
  'grok',
  'droid',
  'aider',
  'cursor',
  'gemini',
];

const RETIRED_HORIZONTAL_MODULES = [
  'agents.js',
  'model.js',
  'effort.js',
  'autonomy.js',
  'instructions.js',
  'history.js',
  'transcript.js',
  'usage-limits.js',
  'codex-limits.js',
  'kimi-limits.js',
  'droid-limits.js',
  'kimi-store.js',
  'opencode-store.js',
  'usage-worker.js',
  'portable.js',
  'asking.js',
];

const RETIRED_IPC_RE =
  /['"](?:agents|model|effort|autonomy|usage):[a-z-]+['"]|['"]sessions:previous['"]/g;

const RETIRED_RENDERER_SYMBOLS_RE =
  /\b(?:startCmdFor|EFFORT_LEVELS|AUTONOMY_LEVELS|SELECTS_ITSELF|NO_QUOTA_AGENTS|TITLED_AGENTS|TabDeskAsking|isGrok)\b/g;

// Exact string literal matching a runtime ID: 'claude', "codex", `droid`, etc.
const RUNTIME_STRING_LITERAL_RE = new RegExp(`(['"\`])(${RUNTIME_IDS.join('|')})\\1`, 'g');

// Unquoted object key naming a runtime ID (excluding CSS/DOM "cursor:" property).
const NON_CSS_RUNTIME_IDS = RUNTIME_IDS.filter((id) => id !== 'cursor');
const RUNTIME_OBJECT_KEY_RE = new RegExp(
  `(?:[{,]\\s*)(${NON_CSS_RUNTIME_IDS.join('|')})\\s*:`,
  'g',
);

function stripComments(source) {
  let out = '';
  let i = 0;
  let quote = null;
  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];
    if (quote) {
      out += ch;
      if (ch === '\\' && i + 1 < source.length) {
        out += next;
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }
    if (ch === '/' && next === '/') {
      while (i < source.length && source[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) {
        if (source[i] === '\n') out += '\n';
        i += 1;
      }
      i += 2;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function findRendererViolations(source, filename) {
  const code = stripComments(source);
  const violations = [];
  const lineAt = (index) => code.slice(0, index).split('\n').length;

  for (const re of [
    RUNTIME_STRING_LITERAL_RE,
    RUNTIME_OBJECT_KEY_RE,
    RETIRED_RENDERER_SYMBOLS_RE,
  ]) {
    re.lastIndex = 0;
    let match;
    while ((match = re.exec(code)) !== null) {
      violations.push(`${filename}:${lineAt(match.index)} matched ${match[0].trim()}`);
    }
  }
  return violations;
}

function listJsFiles(dir, skipRel = new Set()) {
  const results = [];
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      const rel = path.relative(ROOT, full);
      if (skipRel.has(rel)) continue;
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && entry.name.endsWith('.js')) results.push(full);
    }
  };
  walk(dir);
  return results.sort();
}

describe('Renderer runtime neutrality and contract-phase hygiene', () => {
  it('detects synthetic runtime ID conditionals/sets and ignores benign CSS/editor tokens', () => {
    const badSamples = [
      "if (tab.runtimeId === 'claude') doSomething();",
      'const set = new Set(["codex", "grok"]);',
      "switch (id) { case 'droid': return 1; }",
      'const labels = { antigravity: "Agy" };',
      "const cmd = startCmdFor('kimi');",
    ];
    for (const sample of badSamples) {
      assert.ok(
        findRendererViolations(sample, 'sample.js').length > 0,
        `expected violation for: ${sample}`,
      );
    }

    const benignSample = [
      '// Cursor stays in the terminal after switching tabs',
      'const term = new Terminal({ cursorBlink: true });',
      "const theme = { '.cm-cursor, .cm-dropCursor': { borderLeftColor: '#fff' } };",
      'const FILE_URI_RE = /^(?:file|vscode|cursor|windsurf|zed):\\/\\//i;',
      "const WT_MARKERS = ['/.worktrees/', '/.claude/worktrees/'];",
    ].join('\n');
    assert.deepEqual(findRendererViolations(benignSample, 'benign.js'), []);
  });

  it('renderer JS scripts contain zero hardcoded Agent Runtime conditionals or retired symbols', () => {
    const files = listJsFiles(RENDERER_DIR, new Set(['renderer/files.bundle.js']));
    assert.ok(files.length > 0, 'expected renderer JS files');
    const violations = [];
    for (const file of files) {
      const rel = path.relative(ROOT, file);
      const source = fs.readFileSync(file, 'utf8');
      violations.push(...findRendererViolations(source, rel));
    }
    assert.deepEqual(violations, []);
  });

  it('main, preloads, and renderer scripts contain zero retired per-feature IPC channels', () => {
    const targets = [
      path.join(ROOT, 'main.js'),
      path.join(ROOT, 'preload.js'),
      path.join(ROOT, 'settings-preload.js'),
      path.join(ROOT, 'portable-preload.js'),
      path.join(ROOT, 'picker-preload.js'),
      ...listJsFiles(RENDERER_DIR, new Set(['renderer/files.bundle.js'])),
    ];
    const violations = [];
    for (const file of targets) {
      const rel = path.relative(ROOT, file);
      const code = stripComments(fs.readFileSync(file, 'utf8'));
      RETIRED_IPC_RE.lastIndex = 0;
      let match;
      while ((match = RETIRED_IPC_RE.exec(code)) !== null) {
        const line = code.slice(0, match.index).split('\n').length;
        violations.push(`${rel}:${line} matched ${match[0]}`);
      }
    }
    assert.deepEqual(violations, []);
  });

  it('all superseded horizontal runtime modules are deleted from disk and removed from package.json build.files', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    const buildFiles = new Set((pkg.build && pkg.build.files) || []);
    assert.equal(buildFiles.has('runtimes/**'), true, 'runtimes/** must be packaged');

    const remainingOnDisk = RETIRED_HORIZONTAL_MODULES.filter((file) =>
      fs.existsSync(path.join(ROOT, file)),
    );
    const remainingInBuild = RETIRED_HORIZONTAL_MODULES.filter((file) => buildFiles.has(file));

    assert.deepEqual(remainingOnDisk, []);
    assert.deepEqual(remainingInBuild, []);
  });
});
