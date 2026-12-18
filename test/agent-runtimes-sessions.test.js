const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { pathToFileURL } = require('node:url');

const { createAgentRuntimes } = require('../runtimes');

const tempDirs = [];

function makeTempDir(prefix = 'tabdesk-sess-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeExecutable(dir, name) {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  fs.writeFileSync(file, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  fs.chmodSync(file, 0o755);
  return file;
}

function writeFile(file, content, mtimeMs = null) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, 'utf8');
  if (mtimeMs != null) {
    const sec = mtimeMs / 1000;
    fs.utimesSync(file, sec, sec);
  }
}

function jsonl(...records) {
  return records.map((r) => JSON.stringify(r)).join('\n') + '\n';
}

function claudeSlug(cwd) {
  return String(cwd).replace(/[^A-Za-z0-9]/g, '-');
}

function runSqlite(dbFile, sql) {
  fs.mkdirSync(path.dirname(dbFile), { recursive: true });
  execFileSync('sqlite3', [dbFile, sql], { encoding: 'utf8' });
}

function createHarness(opts = {}) {
  const root = makeTempDir();
  const homeDir = path.join(root, 'home');
  const userDataDir = path.join(root, 'userData');
  const binDir = path.join(root, 'bin');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(userDataDir, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });

  const bins = opts.bins || [
    'claude',
    'codex',
    'agy',
    'opencode',
    'kimi',
    'grok',
    'droid',
    'aider',
    'cursor-agent',
  ];
  for (const bin of bins) makeExecutable(binDir, bin);

  const systemPath = process.env.PATH || '/usr/bin:/bin';
  const env = {
    PATH: `${binDir}${path.delimiter}${systemPath}`,
    ...(opts.env || {}),
  };

  let nowMs = opts.startTime ?? 1_750_000_000_000;
  const clock = {
    now: () => nowMs,
    advance(ms) {
      nowMs += ms;
    },
  };

  const runtimes = createAgentRuntimes({
    homeDir,
    userDataDir,
    env,
    ports: { clock, ...(opts.ports || {}) },
  });

  return {
    root,
    homeDir,
    userDataDir,
    runtimes,
    bridge: runtimes.rendererBridge(),
    clock,
  };
}

afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop();
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch (_) {
      /* already removed */
    }
  }
});

describe('AgentRuntimes sessions — Claude Code store, transcript, and Terminal File Links', () => {
  it('lists interactive top-level Claude sessions across symlinks, filters SDK/foreign/unsafe entries, reads transcripts, and extracts links', async () => {
    const customClaude = makeTempDir('tabdesk-claude-cfg-');
    const h = createHarness({ env: { CLAUDE_CONFIG_DIR: customClaude } });

    const phys = path.join(h.root, 'real', 'proj-claude');
    const link = path.join(h.root, 'proj-claude-link');
    fs.mkdirSync(phys, { recursive: true });
    fs.symlinkSync(phys, link);
    const realPhys = fs.realpathSync(phys);

    const snap = h.bridge.bootSnapshot();
    const claudeDesc = snap.installed.find((r) => r.id === 'claude');
    assert.equal(claudeDesc.capabilities.sessionStore, true);
    assert.equal(claudeDesc.capabilities.transcript, true);
    assert.equal(claudeDesc.capabilities.transcriptLinks, true);

    const slugDir = path.join(customClaude, 'projects', claudeSlug(realPhys));
    const linkSlugDir = path.join(customClaude, 'projects', claudeSlug(link));

    // Interactive session with aiTitle rewrite, thinking, tool_use, tool_result, system-reminder, markdown link
    writeFile(
      path.join(slugDir, '11111111-1111-4111-8111-111111111111.jsonl'),
      jsonl(
        {
          type: 'user',
          cwd: realPhys,
          entrypoint: 'cli',
          message: { content: '<system-reminder>skip me</system-reminder>' },
        },
        {
          type: 'user',
          cwd: realPhys,
          entrypoint: 'cli',
          message: { content: 'Inspect the layout' },
        },
        {
          type: 'assistant',
          message: {
            content: [
              { type: 'thinking', thinking: 'secret internal reasoning' },
              { type: 'text', text: 'See [Architecture doc](docs/arch.md:14:2) for details.' },
              { type: 'tool_use', name: 'Read' },
            ],
          },
        },
        {
          type: 'user',
          message: {
            content: [{ type: 'tool_result', content: 'raw huge tool dump payload' }],
          },
        },
        { type: 'ai-title', aiTitle: 'First title' },
        { type: 'ai-title', aiTitle: 'Final   Claude   Title' },
      ),
      2_000_000,
    );

    // Same session mirrored under symlink spelling must dedupe
    writeFile(
      path.join(linkSlugDir, '11111111-1111-4111-8111-111111111111.jsonl'),
      jsonl({ type: 'user', cwd: link }),
      1_900_000,
    );

    // Session falling back to lastPrompt
    writeFile(
      path.join(slugDir, '22222222-2222-4222-8222-222222222222.jsonl'),
      jsonl(
        { type: 'user', cwd: realPhys, message: { content: 'Quick check' } },
        { type: 'last-prompt', lastPrompt: 'Fallback prompt title' },
      ),
      3_000_000,
    );

    // Filtered out: SDK subagent, wrong cwd collision, unsafe flag-like filename
    writeFile(
      path.join(slugDir, '33333333-3333-4333-8333-333333333333.jsonl'),
      jsonl(
        { type: 'user', cwd: realPhys, entrypoint: 'sdk-py' },
        { type: 'ai-title', aiTitle: 'SDK Job' },
      ),
      4_000_000,
    );
    writeFile(
      path.join(slugDir, '44444444-4444-4444-8444-444444444444.jsonl'),
      jsonl(
        { type: 'user', cwd: '/some/other/project' },
        { type: 'ai-title', aiTitle: 'Wrong cwd' },
      ),
      4_500_000,
    );
    writeFile(
      path.join(slugDir, '--dangerously-skip-permissions.jsonl'),
      jsonl({ type: 'user', cwd: realPhys }),
      5_000_000,
    );

    const listed = await h.bridge.listSessions({ cwd: link, runtimeIds: ['claude'] });
    assert.deepEqual(
      listed.map((r) => ({ runtimeId: r.runtimeId, id: r.id, title: r.title })),
      [
        {
          runtimeId: 'claude',
          id: '22222222-2222-4222-8222-222222222222',
          title: 'Fallback prompt title',
        },
        {
          runtimeId: 'claude',
          id: '11111111-1111-4111-8111-111111111111',
          title: 'Final Claude Title',
        },
      ],
    );
    assert.ok(listed.every((r) => r.born > 0 && r.at > 0));

    // Transcript rendering
    const text = await h.runtimes.readTranscript({
      runtimeId: 'claude',
      cwd: link,
      sessionId: '11111111-1111-4111-8111-111111111111',
    });
    assert.ok(text.includes('› Inspect the layout'));
    assert.ok(text.includes('See [Architecture doc](docs/arch.md:14:2) for details.'));
    assert.ok(text.includes('[Read]'));
    assert.equal(text.includes('secret internal reasoning'), false);
    assert.equal(text.includes('raw huge tool dump payload'), false);
    assert.equal(text.includes('skip me'), false);

    // Wrong cwd returns null
    assert.equal(
      await h.runtimes.readTranscript({
        runtimeId: 'claude',
        cwd: '/unrelated/path',
        sessionId: '11111111-1111-4111-8111-111111111111',
      }),
      null,
    );

    // Markdown Terminal File Links (explicit sessionId and unbound fallback)
    const links = await h.runtimes.extractTranscriptLinks({
      runtimeId: 'claude',
      cwd: link,
      projectPath: link,
      sessionId: '11111111-1111-4111-8111-111111111111',
    });
    assert.deepEqual(links, [
      {
        label: 'Architecture doc',
        path: 'docs/arch.md',
        uri: null,
        line: 14,
        column: 2,
        endLine: null,
      },
    ]);

    const unboundLinks = await h.runtimes.extractTranscriptLinks({
      runtimeId: 'claude',
      cwd: link,
      projectPath: link,
    });
    assert.equal(unboundLinks.length, 1);
    assert.equal(unboundLinks[0].label, 'Architecture doc');

    h.runtimes.dispose();
  });
});

describe('AgentRuntimes sessions — Codex SQLite/rollout store, title batch lookup, transcript, and links', () => {
  it('lists Codex sessions from state_5.sqlite across symlinks, looks up batch titles, reads rollout transcripts, and extracts links', async () => {
    const codexHome = makeTempDir('tabdesk-codex-home-');
    const h = createHarness({ env: { CODEX_HOME: codexHome } });

    const phys = path.join(h.root, 'real', 'proj-codex');
    const link = path.join(h.root, 'proj-codex-link');
    fs.mkdirSync(phys, { recursive: true });
    fs.symlinkSync(phys, link);
    const realPhys = fs.realpathSync(phys);

    const codexDesc = h.bridge.bootSnapshot().installed.find((r) => r.id === 'codex');
    assert.equal(codexDesc.capabilities.sessionStore, true);
    assert.equal(codexDesc.capabilities.transcript, true);
    assert.equal(codexDesc.capabilities.transcriptLinks, true);

    const sid = '99999999-9999-4999-8999-999999999999';
    const rolloutFile = path.join(
      codexHome,
      'sessions',
      '2026',
      '12',
      '14',
      `rollout-2026-12-14T10-00-00-${sid}.jsonl`,
    );
    writeFile(
      rolloutFile,
      jsonl(
        { type: 'session_meta', payload: { cwd: realPhys, originator: 'codex_cli_rs' } },
        {
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'developer',
            content: [{ type: 'input_text', text: 'hidden developer prompt' }],
          },
        },
        {
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'user',
            content: [
              { type: 'input_text', text: '# AGENTS.md instructions for ' + realPhys },
              {
                type: 'input_text',
                text: '<environment_context><cwd>' + realPhys + '</cwd></environment_context>',
              },
            ],
          },
        },
        { type: 'event_msg', payload: { type: 'user_message', message: 'Audit the sync layer' } },
        {
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text: 'Audit the sync layer' }],
          },
        },
        {
          type: 'response_item',
          payload: {
            type: 'reasoning',
            summary: [{ type: 'summary_text', text: 'secret chain of thought' }],
          },
        },
        {
          type: 'response_item',
          payload: { type: 'function_call', name: 'exec_command', arguments: '{"cmd":"ls"}' },
        },
        {
          type: 'response_item',
          payload: { type: 'function_call_output', output: 'huge raw stdout dump' },
        },
        {
          type: 'response_item',
          payload: { type: 'custom_tool_call', name: 'apply_patch', input: '*** Begin Patch' },
        },
        {
          type: 'response_item',
          payload: { type: 'custom_tool_call_output', output: 'patch output raw' },
        },
        {
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'assistant',
            content: [
              {
                type: 'output_text',
                text: 'Reviewed [Sync manifest](sync/manifest.js:12:4) and [Notes](vscode://file/tmp/notes.md:3).',
              },
            ],
          },
        },
        {
          type: 'event_msg',
          payload: {
            type: 'item_completed',
            item: {
              type: 'AgentMessage',
              content: [
                {
                  type: 'Text',
                  text: 'Reviewed [Sync manifest](sync/manifest.js:12:4) and [Notes](vscode://file/tmp/notes.md:3).',
                },
              ],
            },
          },
        },
      ),
    );

    const dbFile = path.join(codexHome, 'state_5.sqlite');
    runSqlite(
      dbFile,
      `
      CREATE TABLE threads (
        id TEXT PRIMARY KEY,
        rollout_path TEXT,
        cwd TEXT NOT NULL,
        source TEXT NOT NULL,
        thread_source TEXT,
        title TEXT NOT NULL,
        first_user_message TEXT NOT NULL,
        archived INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        created_at_ms INTEGER,
        updated_at_ms INTEGER,
        recency_at_ms INTEGER NOT NULL DEFAULT 0
      );
      INSERT INTO threads VALUES
        ('${sid}', '${rolloutFile}', '${realPhys}', 'cli', 'user',
         'Codex Sync Audit', 'Audit the sync layer', 0, 1000, 2000, 1000000, 2000000, 2500000),
        ('88888888-8888-4888-8888-888888888888', '', '${realPhys}', 'exec', 'user',
         'Exec run', 'Exec run', 0, 2000, 3000, 2000000, 3000000, 3000000),
        ('77777777-7777-4777-8777-777777777777', '', '${realPhys}', '{"subagent":{"parent":"x"}}', 'user',
         'Subagent JSON', 'Subagent JSON', 0, 2100, 3100, 2100000, 3100000, 3100000),
        ('66666666-6666-4666-8666-666666666666', '', '${realPhys}', 'cli', 'subagent',
         'Subagent col', 'Subagent col', 0, 2200, 3200, 2200000, 3200000, 3200000),
        ('55555555-5555-4555-8555-555555555555', '', '${realPhys}', 'cli', 'user',
         'Archived thread', 'Archived thread', 1, 2300, 3300, 2300000, 3300000, 3300000);
      WITH RECURSIVE noise(n) AS (
        VALUES(1) UNION ALL SELECT n + 1 FROM noise WHERE n < 320
      )
      INSERT INTO threads
        SELECT printf('00000000-0000-4000-8000-%012d', n), '', '/other/proj', 'cli', 'user',
          'Noise', 'Noise', 0, 5000 + n, 5000 + n, 5000000 + n, 5000000 + n, 5000000 + n
        FROM noise;
      `,
    );

    const listed = await h.bridge.listSessions({ cwd: link, runtimeIds: ['codex'] });
    assert.deepEqual(listed, [
      {
        runtimeId: 'codex',
        id: sid,
        title: 'Codex Sync Audit',
        at: 2500000,
        born: 1000000,
      },
    ]);

    // Batch title lookup for tab restore
    const titles = await h.runtimes.lookupSessionTitles({
      runtimeId: 'codex',
      sessionIds: [sid, '--bad-id', 'nonexistent-id'],
    });
    assert.equal(titles.size, 1);
    assert.equal(titles.get(sid), 'Codex Sync Audit');

    // New Codex rollout transcript reader
    const text = await h.runtimes.readTranscript({
      runtimeId: 'codex',
      cwd: link,
      sessionId: sid,
    });
    assert.ok(text.includes('› Audit the sync layer'));
    // Deduplicates mirrored user/assistant turns
    assert.equal(text.split('Audit the sync layer').length - 1, 1);
    assert.equal(text.split('Reviewed [Sync manifest]').length - 1, 1);
    assert.ok(text.includes('[exec_command]'));
    assert.ok(text.includes('[apply_patch]'));
    assert.equal(text.includes('hidden developer prompt'), false);
    assert.equal(text.includes('AGENTS.md instructions'), false);
    assert.equal(text.includes('environment_context'), false);
    assert.equal(text.includes('secret chain of thought'), false);
    assert.equal(text.includes('huge raw stdout dump'), false);
    assert.equal(text.includes('patch output raw'), false);

    // Wrong cwd rejected
    assert.equal(
      await h.runtimes.readTranscript({
        runtimeId: 'codex',
        cwd: '/other/proj',
        sessionId: sid,
      }),
      null,
    );

    // Markdown Terminal File Links (explicit & unbound)
    const links = await h.runtimes.extractTranscriptLinks({
      runtimeId: 'codex',
      cwd: link,
      projectPath: link,
      sessionId: sid,
    });
    assert.deepEqual(links, [
      {
        label: 'Sync manifest',
        path: 'sync/manifest.js',
        uri: null,
        line: 12,
        column: 4,
        endLine: null,
      },
      {
        label: 'Notes',
        path: 'vscode://file/tmp/notes.md:3',
        uri: 'vscode://file/tmp/notes.md:3',
        line: null,
        column: null,
        endLine: null,
      },
    ]);

    const unboundLinks = await h.runtimes.extractTranscriptLinks({
      runtimeId: 'codex',
      cwd: link,
      projectPath: link,
    });
    assert.equal(unboundLinks.length, 2);

    h.runtimes.dispose();
  });

  it('falls back to scanning Codex rollout JSONL files when state_5.sqlite is absent', async () => {
    const codexHome = makeTempDir('tabdesk-codex-rollout-');
    const h = createHarness({ env: { CODEX_HOME: codexHome } });
    const proj = path.join(h.root, 'proj-rollout');
    fs.mkdirSync(proj, { recursive: true });

    const id1 = 'aaaaaaaa-1111-4111-8111-111111111111';
    const id2 = 'bbbbbbbb-2222-4222-8222-222222222222';
    const idExec = 'cccccccc-3333-4333-8333-333333333333';
    const idSub = 'dddddddd-4444-4444-8444-444444444444';

    writeFile(
      path.join(
        codexHome,
        'sessions',
        '2026',
        '12',
        '10',
        `rollout-2026-12-10T10-00-00-${id1}.jsonl`,
      ),
      jsonl(
        { type: 'session_meta', payload: { cwd: proj, originator: 'codex_cli_rs' } },
        {
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'user',
            content: [
              { type: 'input_text', text: '# AGENTS.md instructions for ' + proj },
              { type: 'input_text', text: 'First real rollout prompt' },
            ],
          },
        },
        {
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'assistant',
            content: [{ type: 'output_text', text: 'Rollout fallback answer' }],
          },
        },
      ),
      1_000_000,
    );
    writeFile(
      path.join(
        codexHome,
        'sessions',
        '2026',
        '12',
        '12',
        `rollout-2026-12-12T10-00-00-${id2}.jsonl`,
      ),
      jsonl(
        {
          type: 'session_meta',
          payload: { cwd: proj, originator: 'codex_chatgpt_android_remote' },
        },
        { type: 'event_msg', payload: { type: 'user_message', message: 'From phone' } },
      ),
      2_000_000,
    );
    writeFile(
      path.join(
        codexHome,
        'sessions',
        '2026',
        '12',
        '12',
        `rollout-2026-12-12T11-00-00-${idExec}.jsonl`,
      ),
      jsonl({ type: 'session_meta', payload: { cwd: proj, originator: 'codex_exec' } }),
      3_000_000,
    );
    writeFile(
      path.join(
        codexHome,
        'sessions',
        '2026',
        '12',
        '12',
        `rollout-2026-12-12T12-00-00-${idSub}.jsonl`,
      ),
      jsonl({ type: 'session_meta', payload: { cwd: proj, thread_source: 'subagent' } }),
      4_000_000,
    );

    const listed = await h.bridge.listSessions({ cwd: proj, runtimeIds: ['codex'] });
    assert.deepEqual(
      listed.map((r) => ({ id: r.id, title: r.title })),
      [
        { id: id2, title: 'From phone' },
        { id: id1, title: 'First real rollout prompt' },
      ],
    );

    const text = await h.runtimes.readTranscript({ runtimeId: 'codex', cwd: proj, sessionId: id1 });
    assert.ok(text.includes('› First real rollout prompt'));
    assert.ok(text.includes('Rollout fallback answer'));

    h.runtimes.dispose();
  });
});

describe('AgentRuntimes sessions — Antigravity SQLite store, brain transcript.jsonl, and links', () => {
  it('lists local top-level Antigravity conversations across symlinks/escaped URIs, reads brain transcript.jsonl, and extracts links', async () => {
    const agyHome = makeTempDir('tabdesk-agy-home-');
    const h = createHarness({ env: { AGY_HOME: agyHome } });

    const agyDesc = h.bridge.bootSnapshot().installed.find((r) => r.id === 'antigravity');
    assert.equal(agyDesc.capabilities.sessionStore, true);
    assert.equal(agyDesc.capabilities.transcript, true);
    assert.equal(agyDesc.capabilities.transcriptLinks, true);

    const phys = path.join(h.root, "project's space #1");
    const alias = path.join(h.root, 'agy-alias');
    fs.mkdirSync(phys, { recursive: true });
    fs.symlinkSync(phys, alias);
    const realPhys = fs.realpathSync(phys);
    const uri = pathToFileURL(realPhys).href.replace(/'/g, '%27');
    const workspacesSql = `'${JSON.stringify(['file:///other', uri]).replace(/'/g, "''")}'`;

    for (const id of ['named', 'pending', 'child', 'foreign', 'malformed', '-unsafe']) {
      writeFile(path.join(agyHome, 'conversations', `${id}.db`), '');
    }
    writeFile(path.join(agyHome, 'conversations', 'legacy.pb'), '');

    runSqlite(
      path.join(agyHome, 'conversation_summaries.db'),
      `
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT,
        last_modified_time TEXT,
        workspace_uris TEXT,
        parent_conversation_id TEXT
      );
      INSERT INTO conversation_summaries VALUES
        ('named', 'Native   title', '2026-11-30 12:00:09.123456789+00:00', ${workspacesSql}, ''),
        ('pending', '', '2026-11-30 12:00:08+00:00', ${workspacesSql}, ''),
        ('legacy', 'Older pb title', '2026-11-30 12:00:07+00:00', ${workspacesSql}, ''),
        ('child', 'Subagent', '2026-11-30 12:00:10+00:00', ${workspacesSql}, 'named'),
        ('foreign', 'Foreign workspace', '2026-11-30 12:00:10+00:00', '["file:///other"]', ''),
        ('malformed', 'Bad JSON', '2026-11-30 12:00:10+00:00', '', ''),
        ('missing', 'No local db', '2026-11-30 12:00:10+00:00', ${workspacesSql}, ''),
        ('-unsafe', 'Flag id', '2026-11-30 12:00:10+00:00', ${workspacesSql}, '');
      `,
    );

    const listed = await h.bridge.listSessions({ cwd: alias, runtimeIds: ['antigravity'] });
    assert.deepEqual(
      listed.map((r) => ({ runtimeId: r.runtimeId, id: r.id, title: r.title })),
      [
        { runtimeId: 'antigravity', id: 'named', title: 'Native title' },
        { runtimeId: 'antigravity', id: 'pending', title: null },
        { runtimeId: 'antigravity', id: 'legacy', title: 'Older pb title' },
      ],
    );
    assert.equal(listed[0].at, Date.parse('2026-11-30T12:00:09.123Z'));
    assert.ok(listed[0].born > 0);

    // Brain transcript.jsonl
    const transcriptFile = path.join(
      agyHome,
      'brain',
      'named',
      '.system_generated',
      'logs',
      'transcript.jsonl',
    );
    writeFile(
      transcriptFile,
      jsonl(
        { type: 'SYSTEM_MESSAGE', content: 'hidden system instructions' },
        {
          type: 'USER_INPUT',
          content: '<USER_REQUEST>\nCheck the [user link](ignored.md) and fix bug\n</USER_REQUEST>',
        },
        {
          type: 'PLANNER_RESPONSE',
          thinking: 'secret agy thought [Secret](secret.md)',
          content: 'Inspecting [Router](src/router.js#L20-L30) now.',
          tool_calls: [{ name: 'read_file' }],
        },
        {
          type: 'GENERIC',
          tool_name: 'run_command',
          content: 'huge raw terminal dump output that must not appear',
        },
        {
          type: 'GENERIC',
          content: 'anonymous raw tool payload dump',
        },
        {
          type: 'PLANNER_RESPONSE',
          content: [
            { type: 'thinking', text: 'array thinking leak [Leak1](leak1.md)' },
            { type: 'REASONING', text: 'array reasoning leak [Leak2](leak2.md)' },
            { type: 'text', text: 'All fixed.' },
          ],
        },
      ),
    );

    const text = await h.runtimes.readTranscript({
      runtimeId: 'antigravity',
      cwd: alias,
      sessionId: 'named',
    });
    assert.ok(text.includes('› Check the [user link](ignored.md) and fix bug'));
    assert.equal(text.includes('<USER_REQUEST>'), false);
    assert.equal(text.includes('hidden system instructions'), false);
    assert.equal(text.includes('secret agy thought'), false);
    assert.equal(text.includes('array thinking leak'), false);
    assert.equal(text.includes('array reasoning leak'), false);
    assert.ok(text.includes('Inspecting [Router](src/router.js#L20-L30) now.'));
    assert.ok(text.includes('[read_file]'));
    assert.ok(text.includes('[run_command]'));
    assert.equal(text.includes('huge raw terminal dump'), false);
    assert.equal(text.includes('anonymous raw tool payload'), false);
    assert.ok(text.includes('All fixed.'));

    // Wrong workspace rejected
    assert.equal(
      await h.runtimes.readTranscript({
        runtimeId: 'antigravity',
        cwd: '/completely/unrelated',
        sessionId: 'named',
      }),
      null,
    );

    // Markdown Terminal File Links (only assistant PLANNER_RESPONSE content, never thinking/user)
    const links = await h.runtimes.extractTranscriptLinks({
      runtimeId: 'antigravity',
      cwd: alias,
      projectPath: alias,
      sessionId: 'named',
    });
    assert.deepEqual(links, [
      {
        label: 'Router',
        path: 'src/router.js',
        uri: null,
        line: 20,
        column: null,
        endLine: 30,
      },
    ]);

    const unboundLinks = await h.runtimes.extractTranscriptLinks({
      runtimeId: 'antigravity',
      cwd: alias,
      projectPath: alias,
    });
    assert.equal(unboundLinks.length, 1);
    assert.equal(unboundLinks[0].label, 'Router');

    h.runtimes.dispose();
  });
});

describe('AgentRuntimes sessions — opencode SQLite store, transcript, and links', () => {
  it('lists interactive top-level opencode sessions across symlinks, reads transcripts omitting reasoning, and extracts assistant links', async () => {
    const xdgData = makeTempDir('tabdesk-oc-data-');
    const h = createHarness({ env: { XDG_DATA_HOME: xdgData } });

    const ocDesc = h.bridge.bootSnapshot().installed.find((r) => r.id === 'opencode');
    assert.equal(ocDesc.capabilities.sessionStore, true);
    assert.equal(ocDesc.capabilities.transcript, true);
    assert.equal(ocDesc.capabilities.transcriptLinks, true);

    const phys = path.join(h.root, 'real', 'proj-oc');
    const link = path.join(h.root, 'proj-oc-link');
    fs.mkdirSync(phys, { recursive: true });
    fs.symlinkSync(phys, link);
    const realPhys = fs.realpathSync(phys);

    const dbFile = path.join(xdgData, 'opencode', 'opencode.db');
    runSqlite(
      dbFile,
      `
      CREATE TABLE session (
        id TEXT PRIMARY KEY,
        parent_id TEXT,
        directory TEXT NOT NULL,
        title TEXT NOT NULL,
        time_created INTEGER NOT NULL,
        time_updated INTEGER NOT NULL,
        time_archived INTEGER
      );
      CREATE TABLE message (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        time_created INTEGER NOT NULL,
        time_updated INTEGER NOT NULL,
        data TEXT NOT NULL
      );
      CREATE TABLE part (
        id TEXT PRIMARY KEY,
        message_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        time_created INTEGER NOT NULL,
        time_updated INTEGER NOT NULL,
        data TEXT NOT NULL
      );
      INSERT INTO session VALUES
        ('ses_oc_1', NULL, '${realPhys}', 'Older opencode', 1000000, 1500000, NULL),
        ('ses_oc_2', NULL, '${realPhys}', 'Newer opencode', 2000000, 3500000, NULL),
        ('ses_oc_child', 'ses_oc_2', '${realPhys}', 'Subagent', 3000000, 3600000, NULL),
        ('ses_oc_arch', NULL, '${realPhys}', 'Archived', 4000000, 4500000, 4600000),
        ('ses_oc_other', NULL, '/other/dir', 'Other proj', 5000000, 5500000, NULL),
        ('--bad-oc', NULL, '${realPhys}', 'Flag id', 6000000, 6500000, NULL);
      INSERT INTO message VALUES
        ('msg_u1', 'ses_oc_2', 2000001, 2000001, '{"role":"user","id":"msg_u1"}'),
        ('msg_a1', 'ses_oc_2', 2000002, 2000002, '{"role":"assistant","id":"msg_a1"}');
      INSERT INTO part VALUES
        ('prt_u1', 'msg_u1', 'ses_oc_2', 2000001, 2000001, '{"type":"text","text":"Check config [user](user.md)"}'),
        ('prt_u2', 'msg_u1', 'ses_oc_2', 2000002, 2000002, '{"type":"text","text":"Second user line"}'),
        ('prt_r1', 'msg_a1', 'ses_oc_2', 2000003, 2000003, '{"type":"reasoning","text":"secret reasoning"}'),
        ('prt_a1', 'msg_a1', 'ses_oc_2', 2000004, 2000004, '{"type":"text","text":"Updated [Config](config/app.json:9)"}'),
        ('prt_t1', 'msg_a1', 'ses_oc_2', 2000005, 2000005, '{"type":"tool","tool":"bash"}');
      `,
    );

    const listed = await h.bridge.listSessions({ cwd: link, runtimeIds: ['opencode'] });
    assert.deepEqual(
      listed.map((r) => ({ runtimeId: r.runtimeId, id: r.id, title: r.title })),
      [
        { runtimeId: 'opencode', id: 'ses_oc_2', title: 'Newer opencode' },
        { runtimeId: 'opencode', id: 'ses_oc_1', title: 'Older opencode' },
      ],
    );
    assert.equal(listed[0].born, 2000000);
    assert.equal(listed[0].at, 3500000);

    const text = await h.runtimes.readTranscript({
      runtimeId: 'opencode',
      cwd: link,
      sessionId: 'ses_oc_2',
    });
    assert.ok(text.includes('› Check config [user](user.md)'));
    assert.ok(text.includes('Second user line'));
    assert.equal(text.includes('› Second user line'), false);
    assert.ok(text.includes('Updated [Config](config/app.json:9)'));
    assert.ok(text.includes('[bash]'));
    assert.equal(text.includes('secret reasoning'), false);

    assert.equal(
      await h.runtimes.readTranscript({
        runtimeId: 'opencode',
        cwd: '/other/dir',
        sessionId: 'ses_oc_2',
      }),
      null,
    );

    const links = await h.runtimes.extractTranscriptLinks({
      runtimeId: 'opencode',
      cwd: link,
      projectPath: link,
      sessionId: 'ses_oc_2',
    });
    assert.deepEqual(links, [
      {
        label: 'Config',
        path: 'config/app.json',
        uri: null,
        line: 9,
        column: null,
        endLine: null,
      },
    ]);

    const unbound = await h.runtimes.extractTranscriptLinks({
      runtimeId: 'opencode',
      cwd: link,
      projectPath: link,
    });
    assert.equal(unbound.length, 1);
    assert.equal(unbound[0].label, 'Config');

    h.runtimes.dispose();
  });

  it('prefers opencode v2 schema tables (session_v2, session_message, session_part) over stale legacy v1 tables', async () => {
    const xdgData = makeTempDir('tabdesk-oc-v2-data-');
    const h = createHarness({ env: { XDG_DATA_HOME: xdgData } });

    const phys = path.join(h.root, 'real-oc-v2');
    const link = path.join(h.root, 'link-oc-v2');
    fs.mkdirSync(phys, { recursive: true });
    fs.symlinkSync(phys, link);
    const realPhys = fs.realpathSync(phys);

    const dbFile = path.join(xdgData, 'opencode', 'opencode.db');
    runSqlite(
      dbFile,
      `
      CREATE TABLE session (
        id TEXT PRIMARY KEY,
        parent_id TEXT,
        directory TEXT NOT NULL,
        title TEXT NOT NULL,
        time_created INTEGER NOT NULL,
        time_updated INTEGER NOT NULL,
        time_archived INTEGER
      );
      CREATE TABLE message (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        time_created INTEGER NOT NULL,
        data TEXT NOT NULL
      );
      CREATE TABLE part (
        id TEXT PRIMARY KEY,
        message_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        time_created INTEGER NOT NULL,
        data TEXT NOT NULL
      );
      INSERT INTO session VALUES
        ('ses_stale', NULL, '${realPhys}', 'Stale v1 title', 500000, 600000, NULL);

      CREATE TABLE session_v2 (
        id TEXT PRIMARY KEY,
        parent_id TEXT,
        directory TEXT NOT NULL,
        title TEXT,
        time_created INTEGER NOT NULL,
        time_updated INTEGER NOT NULL,
        time_archived INTEGER
      );
      CREATE TABLE session_message (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        type TEXT NOT NULL,
        seq INTEGER NOT NULL,
        time_created INTEGER NOT NULL,
        time_updated INTEGER NOT NULL,
        data TEXT NOT NULL
      );
      CREATE TABLE session_part (
        message_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        ordinal INTEGER NOT NULL,
        type TEXT NOT NULL,
        time_created INTEGER NOT NULL,
        time_updated INTEGER NOT NULL,
        data TEXT NOT NULL
      );
      INSERT INTO session_v2 VALUES
        ('ses_v2_1', NULL, '${realPhys}', 'Spec 33 implementation', 2000000, 3500000, NULL),
        ('ses_v2_untitled', NULL, '${realPhys}', NULL, 1500000, 1600000, NULL),
        ('ses_v2_child', 'ses_v2_1', '${realPhys}', 'Subagent', 2100000, 3600000, NULL),
        ('ses_v2_arch', NULL, '${realPhys}', 'Archived', 2200000, 3700000, 3800000),
        ('ses_v2_other', NULL, '/other/dir', 'Other proj', 2300000, 3900000, NULL);
      INSERT INTO session_message VALUES
        ('m_sys', 'ses_v2_1', 'system', 1, 2000001, 2000001, '{"text":"ignored system"}'),
        ('m_usr', 'ses_v2_1', 'user', 2, 2000002, 2000002, '{"text":"Inspect [user](user.md)"}'),
        ('m_ast', 'ses_v2_1', 'assistant', 3, 2000003, 2000003, '{"agent":"build"}'),
        ('m_idle', 'ses_v2_1', 'idle', 4, 2000004, 2000004, '{"outcome":"succeeded"}');
      INSERT INTO session_part VALUES
        ('m_ast', 'ses_v2_1', 0, 'reasoning', 2000003, 2000003, '{"type":"reasoning","text":"hidden reasoning"}'),
        ('m_ast', 'ses_v2_1', 1, 'tool', 2000003, 2000003, '{"type":"tool","name":"shell"}'),
        ('m_ast', 'ses_v2_1', 2, 'text', 2000003, 2000003, '{"type":"text","text":"See [Guide](docs/guide.md:12)"}');
      `,
    );

    const listed = await h.bridge.listSessions({ cwd: link, runtimeIds: ['opencode'] });
    assert.deepEqual(
      listed.map((r) => ({ runtimeId: r.runtimeId, id: r.id, title: r.title })),
      [
        { runtimeId: 'opencode', id: 'ses_v2_1', title: 'Spec 33 implementation' },
        { runtimeId: 'opencode', id: 'ses_v2_untitled', title: null },
      ],
    );

    const rec = await h.runtimes.reconcileSessions({
      runtimeId: 'opencode',
      cwd: link,
      sessions: [{ id: 't1', session: 'td-opencode-p', bornAt: 1999000 }],
      claimedIds: [],
    });
    assert.equal(rec.ok, true);
    assert.equal(rec.matches.length, 1);
    assert.equal(rec.matches[0].agentSession, 'ses_v2_1');
    assert.equal(rec.matches[0].title, 'Spec 33 implementation');

    const text = await h.runtimes.readTranscript({
      runtimeId: 'opencode',
      cwd: link,
      sessionId: 'ses_v2_1',
    });
    assert.ok(text && text.includes('› Inspect [user](user.md)'));
    assert.ok(text.includes('[shell]'));
    assert.ok(text.includes('See [Guide](docs/guide.md:12)'));
    assert.equal(text.includes('hidden reasoning'), false);
    assert.equal(text.includes('ignored system'), false);

    assert.equal(
      await h.runtimes.readTranscript({
        runtimeId: 'opencode',
        cwd: '/other/dir',
        sessionId: 'ses_v2_1',
      }),
      null,
    );

    const links = await h.runtimes.extractTranscriptLinks({
      runtimeId: 'opencode',
      cwd: link,
      projectPath: link,
      sessionId: 'ses_v2_1',
    });
    assert.deepEqual(links, [
      {
        label: 'Guide',
        path: 'docs/guide.md',
        uri: null,
        line: 12,
        column: null,
        endLine: null,
      },
    ]);

    const unbound = await h.runtimes.extractTranscriptLinks({
      runtimeId: 'opencode',
      cwd: link,
      projectPath: link,
    });
    assert.equal(unbound.length, 1);
    assert.equal(unbound[0].label, 'Guide');

    h.runtimes.dispose();
  });
});

describe('AgentRuntimes sessions — Kimi Code store, wire.jsonl transcript, and links', () => {
  it('lists Kimi sessions across symlinks (relative & absolute sessionDir), reads wire.jsonl transcripts, and extracts chunked links', async () => {
    const kimiHome = makeTempDir('tabdesk-kimi-home-');
    const h = createHarness({ env: { KIMI_CODE_HOME: kimiHome } });

    const kimiDesc = h.bridge.bootSnapshot().installed.find((r) => r.id === 'kimi');
    assert.equal(kimiDesc.capabilities.sessionStore, true);
    assert.equal(kimiDesc.capabilities.transcript, true);
    assert.equal(kimiDesc.capabilities.transcriptLinks, true);

    const phys = path.join(h.root, 'real', 'proj-kimi');
    const link = path.join(h.root, 'proj-kimi-link');
    fs.mkdirSync(phys, { recursive: true });
    fs.symlinkSync(phys, link);
    const realPhys = fs.realpathSync(phys);

    const idA = 'session_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const idB = 'session_bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const relDirA = path.join('sessions', 'wd_1', idA);
    const absDirB = path.join(kimiHome, 'sessions', 'wd_1', idB);

    writeFile(
      path.join(kimiHome, 'session_index.jsonl'),
      jsonl(
        { sessionId: idA, sessionDir: relDirA, workDir: realPhys },
        { sessionId: idB, sessionDir: absDirB, workDir: realPhys },
        { sessionId: 'session_other', sessionDir: absDirB, workDir: '/other/proj' },
        { sessionId: 'bad id!', sessionDir: absDirB, workDir: realPhys },
      ),
    );
    writeFile(
      path.join(kimiHome, relDirA, 'state.json'),
      JSON.stringify({
        lastPrompt: 'Older Kimi prompt',
        createdAt: '2026-08-01T10:00:00.000Z',
        updatedAt: '2026-08-01T11:00:00.000Z',
      }),
    );
    writeFile(
      path.join(absDirB, 'state.json'),
      JSON.stringify({
        title: 'Newer Kimi title',
        createdAt: '2026-08-04T10:00:00.000Z',
        updatedAt: '2026-08-05T12:00:00.000Z',
      }),
    );
    writeFile(
      path.join(absDirB, 'agents', 'main', 'wire.jsonl'),
      jsonl(
        { type: 'turn.prompt', input: [{ type: 'text', text: 'Inspect Kimi wire' }] },
        {
          type: 'context.append_loop_event',
          event: { type: 'content.part', part: { type: 'think', think: 'hidden kimi thought' } },
        },
        {
          type: 'context.append_loop_event',
          event: { type: 'content.part', part: { type: 'text', text: 'Open [Wire ' } },
        },
        {
          type: 'context.append_loop_event',
          event: { type: 'content.part', part: { type: 'text', text: 'Guide](docs/wire.md:7)' } },
        },
        {
          type: 'context.append_loop_event',
          event: { type: 'tool.call', name: 'Bash' },
        },
      ),
    );

    const listed = await h.bridge.listSessions({ cwd: link, runtimeIds: ['kimi'] });
    assert.deepEqual(
      listed.map((r) => ({ runtimeId: r.runtimeId, id: r.id, title: r.title })),
      [
        { runtimeId: 'kimi', id: idB, title: 'Newer Kimi title' },
        { runtimeId: 'kimi', id: idA, title: 'Older Kimi prompt' },
      ],
    );
    assert.equal(listed[0].born, Date.parse('2026-08-04T10:00:00.000Z'));

    const text = await h.runtimes.readTranscript({
      runtimeId: 'kimi',
      cwd: link,
      sessionId: idB,
    });
    assert.ok(text.includes('› Inspect Kimi wire'));
    assert.ok(text.includes('Open [Wire'));
    assert.ok(text.includes('[Bash]'));
    assert.equal(text.includes('hidden kimi thought'), false);

    assert.equal(
      await h.runtimes.readTranscript({
        runtimeId: 'kimi',
        cwd: '/other/proj',
        sessionId: idB,
      }),
      null,
    );

    const links = await h.runtimes.extractTranscriptLinks({
      runtimeId: 'kimi',
      cwd: link,
      projectPath: link,
      sessionId: idB,
    });
    assert.deepEqual(links, [
      {
        label: 'Wire Guide',
        path: 'docs/wire.md',
        uri: null,
        line: 7,
        column: null,
        endLine: null,
      },
    ]);

    const unbound = await h.runtimes.extractTranscriptLinks({
      runtimeId: 'kimi',
      cwd: link,
      projectPath: link,
    });
    assert.equal(unbound.length, 1);
    assert.equal(unbound[0].label, 'Wire Guide');

    h.runtimes.dispose();
  });
});

describe('AgentRuntimes sessions — Grok store, overlong .cwd scan, updates.jsonl transcript, and links', () => {
  it('caps Grok history at 10, filters subagents/foreign/unsafe entries, joins ACP chunks, and extracts streamed links', async () => {
    const grokHome = makeTempDir('tabdesk-grok-home-');
    const h = createHarness({ env: { GROK_HOME: grokHome } });

    const grokDesc = h.bridge.bootSnapshot().installed.find((r) => r.id === 'grok');
    assert.equal(grokDesc.capabilities.sessionStore, true);
    assert.equal(grokDesc.capabilities.transcript, true);
    assert.equal(grokDesc.capabilities.transcriptLinks, true);

    const phys = path.join(h.root, 'real', 'proj-grok');
    const link = path.join(h.root, 'proj-grok-link');
    fs.mkdirSync(phys, { recursive: true });
    fs.symlinkSync(phys, link);
    const realPhys = fs.realpathSync(phys);

    const groupDir = path.join(grokHome, 'sessions', encodeURIComponent(realPhys));
    const sid = '019f86bd-6407-7b41-82df-5c2c71c85c89';
    const makeSummary = (id, cwd, title, created, updated, extra = {}) => ({
      info: { id, cwd },
      generated_title: title,
      session_summary: title ? `Fallback ${title}` : 'Fallback summary',
      created_at: created,
      updated_at: updated,
      ...extra,
    });

    writeFile(
      path.join(groupDir, sid, 'summary.json'),
      JSON.stringify(
        makeSummary(
          sid,
          realPhys,
          'Grok Primary',
          '2026-08-01T10:00:00.000Z',
          '2026-08-05T11:00:00.000Z',
        ),
      ),
      Date.parse('2026-08-05T11:00:00.000Z'),
    );
    for (let i = 0; i < 11; i += 1) {
      const id = `grok-extra-${String(i).padStart(2, '0')}`;
      const ts = `2026-07-${String(i + 1).padStart(2, '0')}T11:00:00.000Z`;
      writeFile(
        path.join(groupDir, id, 'summary.json'),
        JSON.stringify(makeSummary(id, realPhys, `Extra ${i}`, '2026-07-01T10:00:00.000Z', ts)),
        Date.parse(ts),
      );
    }
    writeFile(
      path.join(groupDir, 'foreign-sess', 'summary.json'),
      JSON.stringify(
        makeSummary(
          'foreign-sess',
          '/other/proj',
          'Wrong cwd',
          '2026-08-04T10:00:00.000Z',
          '2026-08-06T11:00:00.000Z',
        ),
      ),
      Date.parse('2026-08-06T11:00:00.000Z'),
    );
    writeFile(
      path.join(groupDir, 'subagent-sess', 'summary.json'),
      JSON.stringify(
        makeSummary(
          'subagent-sess',
          realPhys,
          'Subagent',
          '2026-08-04T10:00:00.000Z',
          '2026-08-06T11:00:00.000Z',
          { session_kind: 'subagent' },
        ),
      ),
      Date.parse('2026-08-06T11:00:00.000Z'),
    );
    writeFile(
      path.join(groupDir, '--unsafe', 'summary.json'),
      JSON.stringify(
        makeSummary(
          '--unsafe',
          realPhys,
          'Flag id',
          '2026-08-04T10:00:00.000Z',
          '2026-08-06T11:00:00.000Z',
        ),
      ),
      Date.parse('2026-08-06T11:00:00.000Z'),
    );

    const acp = (update) => ({ method: 'session/update', params: { sessionId: sid, update } });
    writeFile(
      path.join(groupDir, sid, 'updates.jsonl'),
      jsonl(
        acp({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'Check ' } }),
        acp({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'Grok' } }),
        acp({
          sessionUpdate: 'agent_thought_chunk',
          content: { type: 'text', text: 'secret grok thought' },
        }),
        acp({
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'See [Grok ' },
        }),
        acp({
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'Spec](specs/grok.md:4:2)' },
        }),
        acp({ sessionUpdate: 'tool_call', title: 'Bash' }),
        acp({ sessionUpdate: 'tool_call_update', rawOutput: { secret: 'raw tool dump' } }),
      ),
    );

    const listed = await h.bridge.listSessions({ cwd: link, runtimeIds: ['grok'] });
    assert.equal(listed.length, 10);
    assert.equal(listed[0].id, sid);
    assert.equal(listed[0].runtimeId, 'grok');
    assert.equal(listed[0].title, 'Grok Primary');
    assert.equal(listed[0].born, Date.parse('2026-08-01T10:00:00.000Z'));
    assert.equal(listed[0].at, Date.parse('2026-08-05T11:00:00.000Z'));
    assert.equal(
      listed.some((r) => ['foreign-sess', 'subagent-sess', '--unsafe'].includes(r.id)),
      false,
    );

    const text = await h.runtimes.readTranscript({
      runtimeId: 'grok',
      cwd: link,
      sessionId: sid,
    });
    assert.ok(text.includes('› Check Grok'));
    assert.ok(text.includes('See [Grok Spec](specs/grok.md:4:2)'));
    assert.ok(text.includes('[Bash]'));
    assert.equal(text.includes('secret grok thought'), false);
    assert.equal(text.includes('raw tool dump'), false);

    assert.equal(
      await h.runtimes.readTranscript({ runtimeId: 'grok', cwd: '/other/proj', sessionId: sid }),
      null,
    );

    const links = await h.runtimes.extractTranscriptLinks({
      runtimeId: 'grok',
      cwd: link,
      projectPath: link,
      sessionId: sid,
    });
    assert.deepEqual(links, [
      {
        label: 'Grok Spec',
        path: 'specs/grok.md',
        uri: null,
        line: 4,
        column: 2,
        endLine: null,
      },
    ]);

    const unbound = await h.runtimes.extractTranscriptLinks({
      runtimeId: 'grok',
      cwd: link,
      projectPath: link,
    });
    assert.equal(unbound.length, 1);
    assert.equal(unbound[0].label, 'Grok Spec');

    // Overlong path (>255 encoded bytes) falls back to .cwd marker scan
    const longCwd = '/very/long/' + 'segment-'.repeat(35) + 'proj';
    const hashGroup = path.join(grokHome, 'sessions', 'slug-hash-overlong');
    writeFile(path.join(hashGroup, '.cwd'), longCwd + '\n');
    writeFile(
      path.join(hashGroup, 'overlong-1', 'summary.json'),
      JSON.stringify(
        makeSummary(
          'overlong-1',
          longCwd,
          'Overlong project',
          '2026-08-01T00:00:00.000Z',
          '2026-08-02T00:00:00.000Z',
        ),
      ),
    );
    const overlongRows = await h.bridge.listSessions({ cwd: longCwd, runtimeIds: ['grok'] });
    assert.equal(overlongRows.length, 1);
    assert.equal(overlongRows[0].id, 'overlong-1');

    h.runtimes.dispose();
  });
});

describe('AgentRuntimes sessions — Droid store, capabilities matrix, and strict runtimeId isolation', () => {
  it('lists Droid sessions excluding callingSessionId subagents across symlinks, reads transcripts, and extracts links', async () => {
    const h = createHarness();

    const droidDesc = h.bridge.bootSnapshot().installed.find((r) => r.id === 'droid');
    assert.equal(droidDesc.capabilities.sessionStore, true);
    assert.equal(droidDesc.capabilities.transcript, true);
    assert.equal(droidDesc.capabilities.transcriptLinks, true);

    const phys = path.join(h.root, 'real', 'proj-droid');
    const link = path.join(h.root, 'proj-droid-link');
    fs.mkdirSync(phys, { recursive: true });
    fs.symlinkSync(phys, link);
    const realPhys = fs.realpathSync(phys);

    const factoryBase = path.join(h.homeDir, '.factory');
    const droidDir = path.join(factoryBase, 'sessions', claudeSlug(realPhys));
    const sid = 'd1d1d1d1-0000-4000-8000-000000000001';
    const subId = 'd2d2d2d2-0000-4000-8000-000000000002';
    const foreignId = 'd3d3d3d3-0000-4000-8000-000000000003';

    writeFile(
      path.join(droidDir, `${sid}.jsonl`),
      jsonl(
        { type: 'session_start', id: sid, cwd: realPhys },
        {
          type: 'message',
          message: { role: 'user', content: [{ type: 'text', text: 'Run droid check' }] },
        },
        {
          type: 'message',
          message: {
            role: 'assistant',
            content: [
              { type: 'thinking', thinking: 'hidden droid thought' },
              { type: 'text', text: 'Look at [Factory Guide](docs/factory.md#L5)' },
              { type: 'tool_use', name: 'Bash' },
            ],
          },
        },
        {
          type: 'message',
          message: {
            role: 'user',
            content: [{ type: 'tool_result', content: 'raw droid tool output', tool_use_id: 't1' }],
          },
        },
        { type: 'compaction_state', summaryText: 'internal compaction state' },
        {
          type: 'message',
          message: { role: 'assistant', content: [{ type: 'text', text: 'Done.' }] },
        },
      ),
      Date.parse('2026-08-05T11:00:00.000Z'),
    );
    writeFile(
      path.join(droidDir, `${subId}.jsonl`),
      jsonl(
        { type: 'session_start', id: subId, cwd: realPhys, callingSessionId: sid },
        {
          type: 'message',
          message: { role: 'user', content: [{ type: 'text', text: 'subtask' }] },
        },
      ),
      Date.parse('2026-08-06T11:00:00.000Z'),
    );

    const extraEntries = [];
    for (let i = 0; i < 11; i += 1) {
      const id = `d0000000-0000-4000-8000-0000000000${String(i).padStart(2, '0')}`;
      const ts = Date.parse(`2026-07-${String(i + 1).padStart(2, '0')}T11:00:00.000Z`);
      writeFile(
        path.join(droidDir, `${id}.jsonl`),
        jsonl(
          { type: 'session_start', id, cwd: realPhys },
          {
            type: 'message',
            message: { role: 'user', content: [{ type: 'text', text: `extra ${i}` }] },
          },
        ),
        ts,
      );
      extraEntries.push({ sessionId: id, cwd: realPhys, title: `Extra ${i}`, mtime: ts });
    }

    writeFile(
      path.join(factoryBase, 'sessions-index.json'),
      JSON.stringify({
        version: 4,
        entries: [
          {
            sessionId: sid,
            cwd: realPhys,
            title: 'Droid Main',
            mtime: Date.parse('2026-08-05T11:00:00.000Z'),
          },
          {
            sessionId: subId,
            cwd: realPhys,
            title: 'Subagent',
            mtime: Date.parse('2026-08-06T11:00:00.000Z'),
          },
          {
            sessionId: foreignId,
            cwd: '/other/proj',
            title: 'Foreign',
            mtime: Date.parse('2026-08-07T11:00:00.000Z'),
          },
          {
            sessionId: 'bad id!',
            cwd: realPhys,
            title: 'Unsafe',
            mtime: Date.parse('2026-08-08T11:00:00.000Z'),
          },
          ...extraEntries,
        ],
      }),
    );

    const listed = await h.bridge.listSessions({ cwd: link, runtimeIds: ['droid'] });
    assert.equal(listed.length, 10);
    assert.equal(listed[0].id, sid);
    assert.equal(listed[0].runtimeId, 'droid');
    assert.equal(listed[0].title, 'Droid Main');
    assert.equal(
      listed.some((r) => r.id === subId || r.id === foreignId),
      false,
    );

    const text = await h.runtimes.readTranscript({
      runtimeId: 'droid',
      cwd: link,
      sessionId: sid,
    });
    assert.ok(text.includes('› Run droid check'));
    assert.ok(text.includes('Look at [Factory Guide](docs/factory.md#L5)'));
    assert.ok(text.includes('[Bash]'));
    assert.ok(text.includes('Done.'));
    assert.equal(text.includes('hidden droid thought'), false);
    assert.equal(text.includes('raw droid tool output'), false);
    assert.equal(text.includes('internal compaction state'), false);

    assert.equal(
      await h.runtimes.readTranscript({ runtimeId: 'droid', cwd: '/other/proj', sessionId: sid }),
      null,
    );

    const links = await h.runtimes.extractTranscriptLinks({
      runtimeId: 'droid',
      cwd: link,
      projectPath: link,
      sessionId: sid,
    });
    assert.deepEqual(links, [
      {
        label: 'Factory Guide',
        path: 'docs/factory.md',
        uri: null,
        line: 5,
        column: null,
        endLine: null,
      },
    ]);

    const unbound = await h.runtimes.extractTranscriptLinks({
      runtimeId: 'droid',
      cwd: link,
      projectPath: link,
    });
    assert.equal(unbound.length, 1);
    assert.equal(unbound[0].label, 'Factory Guide');

    h.runtimes.dispose();
  });

  it('enforces all-9 session capability matrix and strict explicit runtimeId isolation without cross-store probing', async () => {
    const h = createHarness();
    const snap = h.bridge.bootSnapshot();

    const withSessions = ['claude', 'codex', 'antigravity', 'opencode', 'kimi', 'grok', 'droid'];
    const withoutSessions = ['aider', 'cursor'];
    for (const id of withSessions) {
      const desc = snap.installed.find((r) => r.id === id);
      assert.equal(desc.capabilities.sessionStore, true, `${id} should have sessionStore`);
      assert.equal(desc.capabilities.transcript, true, `${id} should have transcript`);
      assert.equal(desc.capabilities.transcriptLinks, true, `${id} should have transcriptLinks`);
    }
    for (const id of withoutSessions) {
      const desc = snap.installed.find((r) => r.id === id);
      assert.equal(desc.capabilities.sessionStore, false, `${id} should not have sessionStore`);
      assert.equal(desc.capabilities.transcript, false, `${id} should not have transcript`);
      assert.equal(
        desc.capabilities.transcriptLinks,
        false,
        `${id} should not have transcriptLinks`,
      );
    }

    const proj = path.join(h.root, 'iso-proj');
    fs.mkdirSync(proj, { recursive: true });
    const sharedId = 'aaaaaaaa-1111-4111-8111-111111111111';
    writeFile(
      path.join(h.homeDir, '.claude', 'projects', claudeSlug(proj), `${sharedId}.jsonl`),
      jsonl(
        { type: 'user', cwd: proj, message: { content: 'Claude only prompt' } },
        { type: 'assistant', message: { content: [{ type: 'text', text: 'See [Doc](a.md)' }] } },
      ),
    );

    // Explicitly querying Claude returns transcript & links
    assert.ok(
      (
        await h.runtimes.readTranscript({ runtimeId: 'claude', cwd: proj, sessionId: sharedId })
      ).includes('Claude only prompt'),
    );
    assert.equal(
      (
        await h.runtimes.extractTranscriptLinks({
          runtimeId: 'claude',
          cwd: proj,
          sessionId: sharedId,
        })
      ).length,
      1,
    );

    // Querying ANY other runtime or plain shell MUST NEVER probe Claude's store
    for (const other of [
      'codex',
      'antigravity',
      'opencode',
      'kimi',
      'grok',
      'droid',
      'aider',
      'cursor',
      null,
    ]) {
      assert.equal(
        await h.runtimes.readTranscript({ runtimeId: other, cwd: proj, sessionId: sharedId }),
        null,
        `readTranscript(${other}) must not probe claude store`,
      );
      assert.deepEqual(
        await h.runtimes.extractTranscriptLinks({
          runtimeId: other,
          cwd: proj,
          sessionId: sharedId,
        }),
        [],
        `extractTranscriptLinks(${other}) must not probe claude store`,
      );
    }

    h.runtimes.dispose();
  });
});

describe('AgentRuntimes sessions — birth-window reconcileSessions across runtimes', () => {
  it('binds fresh sibling sessions and updates bound titles for opencode and Kimi without collisions', async () => {
    const xdgData = makeTempDir('tabdesk-reconcile-oc-');
    const kimiHome = makeTempDir('tabdesk-reconcile-kimi-');
    const h = createHarness({ env: { XDG_DATA_HOME: xdgData, KIMI_CODE_HOME: kimiHome } });
    const proj = path.join(h.root, 'reconcile-proj');
    fs.mkdirSync(proj, { recursive: true });

    // opencode DB with 3 conversations: one already bound, two fresh
    runSqlite(
      path.join(xdgData, 'opencode', 'opencode.db'),
      `
      CREATE TABLE session (
        id TEXT PRIMARY KEY,
        parent_id TEXT,
        directory TEXT NOT NULL,
        title TEXT NOT NULL,
        time_created INTEGER NOT NULL,
        time_updated INTEGER NOT NULL,
        time_archived INTEGER
      );
      INSERT INTO session VALUES
        ('ses_bound', NULL, '${proj}', 'Renamed Bound Title', 100000, 105000, NULL),
        ('ses_fresh_1', NULL, '${proj}', 'First Fresh', 200000, 205000, NULL),
        ('ses_fresh_2', NULL, '${proj}', 'Second Fresh', 300000, 305000, NULL);
      `,
    );

    const ocRec = await h.runtimes.reconcileSessions({
      runtimeId: 'opencode',
      cwd: proj,
      sessions: [
        { id: 'tab-2', session: 'td-opencode-p-2', bornAt: 298000 },
        { id: 'tab-bound', session: 'td-opencode-p', bornAt: 99000, agentSession: 'ses_bound' },
        { id: 'tab-1', session: 'td-opencode-p-1', bornAt: 202000 }, // within 5s slack of 200000
      ],
    });
    assert.equal(ocRec.ok, true);
    const byTab = new Map(ocRec.matches.map((m) => [m.id, m]));
    assert.equal(byTab.get('tab-bound').agentSession, 'ses_bound');
    assert.equal(byTab.get('tab-bound').title, 'Renamed Bound Title');
    assert.equal(byTab.get('tab-bound').newlyBound, false);
    assert.equal(byTab.get('tab-1').agentSession, 'ses_fresh_1');
    assert.equal(byTab.get('tab-1').title, 'First Fresh');
    assert.equal(byTab.get('tab-1').newlyBound, true);
    assert.equal(byTab.get('tab-2').agentSession, 'ses_fresh_2');
    assert.equal(byTab.get('tab-2').title, 'Second Fresh');
    assert.equal(byTab.get('tab-2').newlyBound, true);

    // Kimi fresh binding
    const kimiId = 'session_kimi_fresh_1';
    const kimiDir = path.join(kimiHome, 'sessions', 'wd', kimiId);
    writeFile(
      path.join(kimiHome, 'session_index.jsonl'),
      jsonl({ sessionId: kimiId, sessionDir: kimiDir, workDir: proj }),
    );
    writeFile(
      path.join(kimiDir, 'state.json'),
      JSON.stringify({
        title: 'Kimi Auto Title',
        createdAt: '2026-09-01T10:00:05.000Z',
        updatedAt: '2026-09-01T10:01:00.000Z',
      }),
    );
    const kimiRec = await h.runtimes.reconcileSessions({
      runtimeId: 'kimi',
      cwd: proj,
      sessions: [{ id: 'tab-k', bornAt: Date.parse('2026-09-01T10:00:00.000Z') }],
    });
    assert.equal(kimiRec.ok, true);
    assert.equal(kimiRec.matches.length, 1);
    assert.equal(kimiRec.matches[0].agentSession, kimiId);
    assert.equal(kimiRec.matches[0].title, 'Kimi Auto Title');
    assert.equal(kimiRec.matches[0].newlyBound, true);

    // Unsupported runtimes and plain shell return unsupported
    for (const unsupported of ['aider', 'cursor', null]) {
      const res = await h.runtimes.reconcileSessions({
        runtimeId: unsupported,
        cwd: proj,
        sessions: [{ id: 'tab-x', bornAt: 1000 }],
      });
      assert.deepEqual(res, { ok: false, reason: 'unsupported', matches: [] });
    }

    h.runtimes.dispose();
  });

  it('enforces restored tmuxCreatedAt recovery windows and ambiguity guards for Antigravity sessions', async () => {
    const agyHome = makeTempDir('tabdesk-reconcile-agy-');
    const h = createHarness({ env: { AGY_HOME: agyHome } });
    const proj = path.join(h.root, 'agy-restore-proj');
    fs.mkdirSync(proj, { recursive: true });
    const realProj = fs.realpathSync(proj);
    const uri = pathToFileURL(realProj).href;
    const wsSql = `'${JSON.stringify([uri]).replace(/'/g, "''")}'`;

    const convFile = path.join(agyHome, 'conversations', 'conv-one.db');
    writeFile(convFile, '');
    const born = fs.statSync(convFile).birthtimeMs;

    runSqlite(
      path.join(agyHome, 'conversation_summaries.db'),
      `
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT,
        last_modified_time TEXT,
        workspace_uris TEXT,
        parent_conversation_id TEXT
      );
      INSERT INTO conversation_summaries VALUES
        ('conv-one', 'Recovered Antigravity', '2026-12-01 10:00:00+00:00', ${wsSql}, '');
      `,
    );

    // Unambiguous match inside [tmuxCreatedAt, tmuxCreatedAt + 120_000]
    const okRec = await h.runtimes.reconcileSessions({
      runtimeId: 'antigravity',
      cwd: proj,
      sessions: [{ id: 'restored-1', tmuxCreatedAt: born - 30_000 }],
    });
    assert.equal(okRec.ok, true);
    assert.equal(okRec.matches.length, 1);
    assert.equal(okRec.matches[0].agentSession, 'conv-one');
    assert.equal(okRec.matches[0].title, 'Recovered Antigravity');
    assert.equal(okRec.matches[0].newlyBound, true);

    // Out of window (>120s old or born before tmuxCreatedAt) or null tmuxCreatedAt -> no match
    const outOfWindow = await h.runtimes.reconcileSessions({
      runtimeId: 'antigravity',
      cwd: proj,
      sessions: [
        { id: 'too-old', tmuxCreatedAt: born - 130_000 },
        { id: 'too-new', tmuxCreatedAt: born + 1_000 },
        { id: 'no-stamp', tmuxCreatedAt: null },
      ],
    });
    assert.deepEqual(outOfWindow.matches, []);

    // Contested: two restored tabs whose windows both cover conv-one -> neither claims it
    const contested = await h.runtimes.reconcileSessions({
      runtimeId: 'antigravity',
      cwd: proj,
      sessions: [
        { id: 'r-a', tmuxCreatedAt: born - 40_000 },
        { id: 'r-b', tmuxCreatedAt: born - 10_000 },
      ],
    });
    assert.deepEqual(contested.matches, []);

    // Ambiguous: two conversations fall inside one restored tab's 120s window -> refuses to guess
    writeFile(path.join(agyHome, 'conversations', 'conv-two.db'), '');
    runSqlite(
      path.join(agyHome, 'conversation_summaries.db'),
      `INSERT INTO conversation_summaries VALUES
        ('conv-two', 'Second Antigravity', '2026-12-01 10:01:00+00:00', ${wsSql}, '');`,
    );
    const ambiguous = await h.runtimes.reconcileSessions({
      runtimeId: 'antigravity',
      cwd: proj,
      sessions: [{ id: 'r-single', tmuxCreatedAt: born - 20_000 }],
    });
    assert.deepEqual(ambiguous.matches, []);

    h.runtimes.dispose();
  });
});
