const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const { createProjectFiles } = require('../project-files');
const {
  classifyExternalTarget,
  createTerminalLinks,
  extractMarkdownFileLinks,
  parseFileUrl,
} = require('../terminal-links');
const {
  extractFileCandidates,
  extractUnderlinedSpans,
  parseFileUri,
  readLogicalLine,
} = require('../renderer/terminal-links');

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'tabdesk-term-links-'));
}

function makeFakeBuffer(rows) {
  return {
    getLine(index) {
      const row = rows[index];
      if (!row) return undefined;
      return {
        isWrapped: Boolean(row.wrapped),
        length: row.text.length,
        translateToString(trimRight) {
          return trimRight ? row.text.replace(/\s+$/, '') : row.text;
        },
        getCell(col) {
          const ch = row.text[col];
          if (ch === undefined) return undefined;
          const underlined = Array.isArray(row.underline)
            ? row.underline.some(([s, e]) => col >= s && col < e)
            : false;
          return {
            getChars: () => ch,
            getWidth: () => 1,
            isUnderline: () => (underlined ? 1 : 0),
          };
        },
      };
    },
  };
}

test('parseFileUri and parseFileUrl handle local URIs, encodings, hashes, and reject remote hosts', () => {
  const withHash = parseFileUri('file:///srv/dev/app/my%20file.js#L42-L50');
  assert.equal(withHash.path, '/srv/dev/app/my file.js');
  assert.equal(withHash.line, 42);
  assert.equal(withHash.endLine, 50);

  const withCol = parseFileUri('file://localhost/srv/dev/app/main.js#L12C5');
  assert.equal(withCol.path, '/srv/dev/app/main.js');
  assert.equal(withCol.line, 12);
  assert.equal(withCol.column, 5);

  const withColon = parseFileUrl('file:///nonexistent/foo.js:18:4');
  assert.equal(withColon.path, '/nonexistent/foo.js');
  assert.equal(withColon.line, 18);
  assert.equal(withColon.column, 4);

  assert.equal(parseFileUrl('file://evil.example/etc/passwd'), null);
  assert.equal(parseFileUri('file:///tmp/bad%00path'), null);

  // Local hostname in file:// URI (e.g. ls --hyperlink, ripgrep, OSC 8 spec)
  const localHostUri = `file://${os.hostname()}/srv/dev/app/main.js#L7`;
  const localHostParsed = parseFileUrl(localHostUri);
  assert.equal(localHostParsed.path, '/srv/dev/app/main.js');
  assert.equal(localHostParsed.line, 7);

  // Editor URI schemes emitted by Codex and other CLIs
  for (const scheme of ['vscode', 'vscode-insiders', 'cursor', 'windsurf', 'zed']) {
    const uri = `${scheme}://file/srv/dev/app/my%20file.js:42:5`;
    const fromRenderer = parseFileUri(uri);
    const fromMain = parseFileUrl(uri);
    assert.equal(fromRenderer.path, '/srv/dev/app/my file.js');
    assert.equal(fromRenderer.line, 42);
    assert.equal(fromRenderer.column, 5);
    assert.equal(fromMain.path, '/srv/dev/app/my file.js');
    assert.equal(fromMain.line, 42);
    assert.equal(fromMain.column, 5);
  }
  const doubleSlash = parseFileUrl('vscode://file//srv/dev/app/main.js:10');
  assert.equal(doubleSlash.path, '/srv/dev/app/main.js');
  assert.equal(doubleSlash.line, 10);

  // Reject unsafe schemes and non-file editor hosts
  assert.equal(parseFileUri('vscode://settings/editor'), null);
  assert.equal(parseFileUrl('vscode://settings/editor'), null);
  assert.equal(parseFileUri('javascript:alert(1)'), null);
  assert.equal(parseFileUrl('javascript:alert(1)'), null);
});

test('extractFileCandidates parses absolute, home, relative, URI, and bare paths while skipping web URLs', () => {
  const line = [
    'See /srv/dev/tabdesk/main.js:42:5,',
    '~/notes.md#L10-L20',
    'renderer/renderer.js(12,3)',
    './README.md',
    'package.json:8',
    'file:///tmp/report.txt#L3',
    'and https://example.com/foo/bar.js:10.',
  ].join(' ');

  const found = extractFileCandidates(line);
  assert.deepEqual(
    found.map((c) => ({ path: c.path, line: c.line, column: c.column, endLine: c.endLine })),
    [
      { path: '/srv/dev/tabdesk/main.js', line: 42, column: 5, endLine: null },
      { path: '~/notes.md', line: 10, column: null, endLine: 20 },
      { path: 'renderer/renderer.js', line: 12, column: 3, endLine: null },
      { path: './README.md', line: null, column: null, endLine: null },
      { path: 'package.json', line: 8, column: null, endLine: null },
      { path: '/tmp/report.txt', line: 3, column: null, endLine: null },
    ],
  );
});

test('readLogicalLine joins wrapped rows and maps offsets to 1-based inclusive buffer ranges', () => {
  const buffer = makeFakeBuffer([
    { text: 'Check /srv/dev/tabde', wrapped: false },
    { text: 'sk/renderer/renderer', wrapped: true },
    { text: '.js:42 now          ', wrapped: true },
  ]);

  const logical = readLogicalLine(buffer, 2);
  assert.equal(logical.text, 'Check /srv/dev/tabdesk/renderer/renderer.js:42 now');
  const [candidate] = extractFileCandidates(logical.text);
  assert.equal(candidate.path, '/srv/dev/tabdesk/renderer/renderer.js');
  assert.equal(candidate.line, 42);

  const range = logical.toBufferRange(candidate.start, candidate.end);
  assert.deepEqual(range, {
    start: { x: 7, y: 1 },
    end: { x: 6, y: 3 },
  });
});

test('createTerminalLinks resolves paths and routes project, worktree, binary, external, and blocked files', async () => {
  const root = makeTempDir();
  const projectDir = path.join(root, 'repo');
  const worktreeDir = path.join(projectDir, '.worktrees', 'feat-a');
  const outsideDir = path.join(root, 'outside');
  const homeDir = path.join(root, 'home');
  fs.mkdirSync(projectDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });
  fs.mkdirSync(homeDir, { recursive: true });

  execFileSync('git', ['init', '-b', 'main'], { cwd: projectDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: projectDir });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: projectDir });

  const mainText = path.join(projectDir, 'src', 'app.js');
  const projectScript = path.join(projectDir, 'run.sh');
  const projectBin = path.join(projectDir, 'logo.png');
  fs.mkdirSync(path.dirname(mainText), { recursive: true });
  fs.writeFileSync(mainText, 'console.log("hi");\n');
  fs.writeFileSync(projectScript, '#!/bin/sh\necho hi\n');
  fs.chmodSync(projectScript, 0o755);
  fs.writeFileSync(projectBin, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));

  execFileSync('git', ['add', '.'], { cwd: projectDir });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: projectDir, stdio: 'ignore' });
  execFileSync('git', ['worktree', 'add', '-b', 'feat-a', worktreeDir], {
    cwd: projectDir,
    stdio: 'ignore',
  });

  const wtFile = path.join(worktreeDir, 'src', 'app.js');
  const outsideText = path.join(outsideDir, 'notes.md');
  const outsideDesktop = path.join(outsideDir, 'evil.desktop');
  const outsideExec = path.join(outsideDir, 'tool');
  const homeFile = path.join(homeDir, 'todo.txt');
  fs.writeFileSync(outsideText, '# Notes\n');
  fs.writeFileSync(outsideDesktop, '[Desktop Entry]\nExec=id\n');
  fs.writeFileSync(outsideExec, '#!/bin/sh\necho no\n');
  fs.chmodSync(outsideExec, 0o755);
  fs.writeFileSync(homeFile, 'buy milk\n');

  const projectFiles = createProjectFiles();
  projectFiles.admitProject(projectDir, 'configured');

  const openedExternal = [];
  const terminalLinks = createTerminalLinks({
    projectFiles,
    os: { homedir: () => homeDir },
    shell: {
      openPath: async (p) => {
        openedExternal.push(p);
        return '';
      },
    },
  });

  try {
    // resolvePaths
    const resolved = await terminalLinks.resolvePaths({
      cwd: worktreeDir,
      candidates: [{ path: 'src/app.js' }, { path: '~/todo.txt' }, { path: 'does/not/exist.js' }],
    });
    assert.equal(resolved.results[0].exists, true);
    assert.equal(resolved.results[0].resolvedPath, wtFile);
    assert.equal(resolved.results[1].exists, true);
    assert.equal(resolved.results[1].resolvedPath, homeFile);
    assert.equal(resolved.results[2].exists, false);

    // Worktree file routes to worktree root, NOT main root
    const wtRes = await terminalLinks.openTarget({
      target: 'src/app.js',
      cwd: worktreeDir,
      projectPath: projectDir,
      line: 1,
      column: 4,
    });
    assert.equal(wtRes.ok, true);
    assert.equal(wtRes.mode, 'project-files');
    assert.equal(wtRes.kind, 'file');
    assert.equal(wtRes.relativePath, 'src/app.js');
    assert.equal(wtRes.line, 1);
    assert.equal(wtRes.column, 4);

    // Main project executable text script opens safely in Project Files (never executed)
    const scriptRes = await terminalLinks.openTarget({
      target: projectScript,
      cwd: projectDir,
      projectPath: projectDir,
    });
    assert.equal(scriptRes.ok, true);
    assert.equal(scriptRes.mode, 'project-files');
    assert.equal(scriptRes.relativePath, 'run.sh');
    assert.notEqual(scriptRes.rootId, wtRes.rootId);

    // In-project directory routes to Project Files
    const dirRes = await terminalLinks.openTarget({
      target: path.join(projectDir, 'src'),
      cwd: projectDir,
      projectPath: projectDir,
    });
    assert.equal(dirRes.ok, true);
    assert.equal(dirRes.mode, 'project-files');
    assert.equal(dirRes.kind, 'directory');
    assert.equal(dirRes.relativePath, 'src');

    // In-project binary falls back to external open
    const binRes = await terminalLinks.openTarget({
      target: projectBin,
      cwd: projectDir,
      projectPath: projectDir,
    });
    assert.equal(binRes.ok, true);
    assert.equal(binRes.mode, 'external');
    assert.equal(openedExternal.at(-1), fs.realpathSync(projectBin));

    // Outside-project text file opens externally
    const outRes = await terminalLinks.openTarget({
      target: outsideText,
      cwd: projectDir,
      projectPath: projectDir,
    });
    assert.equal(outRes.ok, true);
    assert.equal(outRes.mode, 'external');
    assert.equal(openedExternal.at(-1), fs.realpathSync(outsideText));

    // Outside-project .desktop and +x executable are blocked
    const beforeBlocked = openedExternal.length;
    const desktopRes = await terminalLinks.openTarget({
      target: outsideDesktop,
      cwd: projectDir,
      projectPath: projectDir,
    });
    assert.equal(desktopRes.ok, false);
    assert.equal(desktopRes.reason, 'blocked-executable');

    const execRes = await terminalLinks.openTarget({
      target: outsideExec,
      cwd: projectDir,
      projectPath: projectDir,
    });
    assert.equal(execRes.ok, false);
    assert.equal(execRes.reason, 'blocked-executable');
    assert.equal(openedExternal.length, beforeBlocked);

    // Missing file returns reason: 'missing'
    const missingRes = await terminalLinks.openTarget({
      target: path.join(projectDir, 'missing.js'),
      cwd: projectDir,
      projectPath: projectDir,
    });
    assert.equal(missingRes.ok, false);
    assert.equal(missingRes.reason, 'missing');

    // Codex-style vscode://file/ URI routes to Project Files with line & column
    const vscodeRes = await terminalLinks.openTarget({
      uri: `vscode://file${mainText}:2:3`,
      cwd: projectDir,
      projectPath: projectDir,
    });
    assert.equal(vscodeRes.ok, true);
    assert.equal(vscodeRes.mode, 'project-files');
    assert.equal(vscodeRes.relativePath, 'src/app.js');
    assert.equal(vscodeRes.line, 2);
    assert.equal(vscodeRes.column, 3);

    // classifyExternalTarget allows directories
    const extDir = classifyExternalTarget(outsideDir);
    assert.equal(extDir.allowed, true);
    assert.equal(extDir.kind, 'directory');
  } finally {
    projectFiles.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('extractMarkdownFileLinks parses relative, space-quoted, line-numbered links and skips web/image/unsafe links', () => {
  const md = [
    '- [Läs överlämningen](.worktrees/wt-1/docs/README.md)',
    '- [Hämta hela paketet som ZIP](.worktrees/wt-1/bundle.zip)',
    '- [My Report](<docs/My Report.md:12:4>)',
    '- [`main.js`](src/main.js#L10-L20)',
    '- ![Preview](docs/preview.png)',
    '- [Web](https://example.com/docs)',
    '- [Bad](javascript:alert(1))',
    '- [Läs överlämningen](.worktrees/wt-2/docs/README.md:5)',
  ].join('\n');

  const map = extractMarkdownFileLinks(md);
  assert.deepEqual(map.get('Läs överlämningen'), {
    path: '.worktrees/wt-2/docs/README.md',
    uri: null,
    line: 5,
    column: null,
    endLine: null,
  });
  assert.deepEqual(map.get('Hämta hela paketet som ZIP'), {
    path: '.worktrees/wt-1/bundle.zip',
    uri: null,
    line: null,
    column: null,
    endLine: null,
  });
  assert.deepEqual(map.get('My Report'), {
    path: 'docs/My Report.md',
    uri: null,
    line: 12,
    column: 4,
    endLine: null,
  });
  assert.equal(map.get('main.js').path, 'src/main.js');
  assert.equal(map.get('main.js').line, 10);
  assert.equal(map.get('main.js').endLine, 20);
  assert.equal(map.has('Preview'), false);
  assert.equal(map.has('Web'), false);
  assert.equal(map.has('Bad'), false);
});

test('extractUnderlinedSpans finds wrapped underlined titles and ignores rules and excluded ranges', () => {
  const buffer = makeFakeBuffer([
    { text: '  • Hämta hela pake', wrapped: false, underline: [[4, 19]] },
    { text: 'tet som ZIP        ', wrapped: true, underline: [[0, 11]] },
    { text: '───────────────────', wrapped: false, underline: [[0, 19]] },
  ]);

  const logical = readLogicalLine(buffer, 1);
  const spans = extractUnderlinedSpans(logical);
  assert.deepEqual(spans, [{ start: 4, end: 30, text: 'Hämta hela paketet som ZIP' }]);

  const ruleLogical = readLogicalLine(buffer, 3);
  assert.deepEqual(extractUnderlinedSpans(ruleLogical), []);
});

test('createTerminalLinks resolves underlined Codex and Claude titled links from session transcripts', async () => {
  const root = makeTempDir();
  const projectDir = path.join(root, 'atdev');
  const wtDir = path.join(projectDir, '.worktrees', 'blue-glass');
  const codexSessionsDir = path.join(root, 'codex-sessions');
  const codexDayDir = path.join(codexSessionsDir, '2026', '12', '14');
  const claudeProjectsDir = path.join(root, 'claude-projects');
  fs.mkdirSync(path.join(wtDir, 'docs'), { recursive: true });
  fs.mkdirSync(codexDayDir, { recursive: true });

  const readmeFile = path.join(wtDir, 'docs', 'README.md');
  const zipFile = path.join(wtDir, 'ATDev-Blue-glass.zip');
  fs.writeFileSync(readmeFile, '# Blue glass handoff\n');
  fs.writeFileSync(zipFile, Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0x01]));

  const codexRollout = path.join(
    codexDayDir,
    'rollout-2026-12-14T08-16-34-01a2713c-6831-75b1-9130-b44975d18d4e.jsonl',
  );
  fs.writeFileSync(
    codexRollout,
    [
      JSON.stringify({ type: 'session_meta', payload: { cwd: projectDir } }),
      JSON.stringify({
        type: 'event_msg',
        payload: {
          type: 'item_completed',
          item: {
            type: 'AgentMessage',
            content: [
              {
                type: 'Text',
                text: [
                  '- [Läs överlämningen](.worktrees/blue-glass/docs/README.md)',
                  '- [Hämta hela paketet som ZIP](.worktrees/blue-glass/ATDev-Blue-glass.zip)',
                ].join('\n'),
              },
            ],
          },
        },
      }),
    ].join('\n') + '\n',
  );

  const history = require('../history');
  const claudeDir = path.join(claudeProjectsDir, history.claudeDirFor(projectDir));
  fs.mkdirSync(claudeDir, { recursive: true });
  fs.writeFileSync(
    path.join(claudeDir, 'sess-123.jsonl'),
    JSON.stringify({
      type: 'assistant',
      message: {
        content: [
          { type: 'text', text: 'Se [Överlämning](.worktrees/blue-glass/docs/README.md:1)' },
        ],
      },
    }) + '\n',
  );

  const terminalLinks = createTerminalLinks({
    codexDb: path.join(root, 'missing.sqlite'),
    codexSessionsDir,
    claudeProjectsDir,
    shell: { openPath: async () => '' },
  });

  try {
    const codexRes = await terminalLinks.resolvePaths({
      cwd: projectDir,
      projectPath: projectDir,
      agent: 'codex',
      labels: [
        { text: 'Läs överlämningen' },
        { text: 'Hämta hela paketet som ZIP' },
        { text: 'Blue glass' },
      ],
    });
    assert.equal(codexRes.labelResults[0].exists, true);
    assert.equal(codexRes.labelResults[0].resolvedPath, readmeFile);
    assert.equal(codexRes.labelResults[1].exists, true);
    assert.equal(codexRes.labelResults[1].resolvedPath, zipFile);
    assert.equal(codexRes.labelResults[2].exists, false);

    const claudeRes = await terminalLinks.resolvePaths({
      cwd: projectDir,
      projectPath: projectDir,
      agent: 'claude',
      agentSession: 'sess-123',
      labels: [{ text: 'Överlämning' }],
    });
    assert.equal(claudeRes.labelResults[0].exists, true);
    assert.equal(claudeRes.labelResults[0].resolvedPath, readmeFile);
    assert.equal(claudeRes.labelResults[0].line, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
