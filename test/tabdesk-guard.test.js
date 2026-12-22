const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { RESTART_EXIT_CODE } = require('../main-lifecycle');

// Runs the real guard against a stand-in tabdesk.sh that exits with each status
// in turn, and reports how many times it was started.
function runGuard(t, statuses) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tabdesk-guard-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'extras'));
  fs.copyFileSync(
    path.join(__dirname, '..', 'extras', 'tabdesk-guard.sh'),
    path.join(root, 'extras', 'tabdesk-guard.sh'),
  );
  fs.writeFileSync(
    path.join(root, 'tabdesk.sh'),
    [
      '#!/bin/sh',
      `echo "guard=$TABDESK_GUARD" >> "${root}/starts"`,
      `n=$(wc -l < "${root}/starts")`,
      `set -- ${statuses.join(' ')}`,
      'shift $((n - 1))',
      'exit "${1:-0}"',
      '',
    ].join('\n'),
    { mode: 0o755 },
  );
  const result = spawnSync('sh', [path.join(root, 'extras', 'tabdesk-guard.sh')], {
    env: { PATH: process.env.PATH, HOME: root, XDG_CACHE_HOME: path.join(root, 'cache') },
    timeout: 20_000,
  });
  assert.equal(result.error, undefined);
  return {
    starts: fs.readFileSync(path.join(root, 'starts'), 'utf8').trim().split('\n'),
    log: fs.readFileSync(path.join(root, 'cache', 'tabdesk-guard.log'), 'utf8'),
  };
}

test('the guard starts TabDesk again each time it asks for a restart', (t) => {
  // More restarts than the guard tolerates failed starts: none count as one.
  const requests = Array(6).fill(RESTART_EXIT_CODE);
  const { starts, log } = runGuard(t, [...requests, 0]);

  assert.equal(starts.length, 7);
  assert.ok(starts.every((line) => line === 'guard=1'));
  assert.equal(log.match(/restart requested/g).length, 6);
  assert.doesNotMatch(log, /fast failure/);
});

test('a clean quit ends the guard', (t) => {
  assert.equal(runGuard(t, [0, 0]).starts.length, 1);
});
