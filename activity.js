// What tmux knows about sessions this window has not opened.
//
// A tab whose terminal was never created has no pty, and a pty is the only
// thing that reports output — so after a restart, when every restored session
// is in exactly that state, the rail's dots have nothing to go on and sit
// still while the agents work. tmux provides these details in one listing:
//
//   #{window_activity}      when the window last wrote something
//   #{pane_id}              the exact pane, for checking Antigravity redraws
//   #{pane_current_path}    where the shell inside actually is (an agent that
//                           cd'd into a worktree leaves tab.cwd on the project
//                           root — the status bar needs the live path)
//   #{pane_title}           the title the program inside set, which is where a
//                           runtime says out loud that it needs you
//
// The window's activity stamp and not the session's: `#{session_activity}`
// only moves while a client is attached, which is precisely the case this
// exists to cover. Measured on tmux 3.4 — a detached session running a shell
// kept session_activity frozen while window_activity followed every line.
//
// Fields are tab-separated so paths and titles can hold spaces. The listing is
// per pane, and a session can hold several, so the newest one speaks for the
// session. Stamps are whole seconds, which is why a poll-driven tab needs a
// wider silence window than a pty-driven one (see POLL_IDLE_MS in the renderer).
const { createHash } = require('crypto');

const ARGS = [
  'list-panes', '-a', '-F',
  '#{session_name}\t#{window_activity}\t#{pane_id}\t#{pane_current_path}\t#{pane_title}',
];

// Slower than the eye needs, fast enough that "it went quiet" arrives while
// you still care. Each poll is one short-lived tmux process.
const POLL_MS = 2000;

// Only TabDesk's own sessions: anything else on the machine's tmux server
// belongs to somebody else and is none of the rail's business.
/**
 * @param {string} stdout
 * @returns {Record<string, {at: number, pane: string, title: string, cwd: string}>}
 */
function parse(stdout) {
  /** @type {Record<string, {at: number, pane: string, title: string, cwd: string}>} */
  const out = {};
  for (const line of String(stdout || '').split('\n')) {
    if (!line) continue;
    const parts = line.split('\t');
    if (parts.length < 4) continue;
    const name = parts[0];
    if (!name.startsWith('td-')) continue;
    const at = Number(parts[1]);
    if (!Number.isFinite(at)) continue;
    const pane = parts[2];
    const cwd = parts[3];
    const title = parts.slice(4).join('\t').trim();
    const prev = out[name];
    if (!prev || at > prev.at) out[name] = { at, pane, title, cwd };
    else {
      if (!prev.title && title) prev.title = title;
      if (!prev.cwd && cwd) prev.cwd = cwd;
    }
  }
  return out;
}

// agy periodically repaints an unchanged prompt. Compare the visible text on
// each new tmux stamp so a redraw leaves the last meaningful activity intact.
// Retain only a digest of the screen. A failed capture uses the raw stamp.
function createReader(execFile) {
  const seen = new Map();
  const run = (args, options = {}) => new Promise((resolve) => {
    execFile('tmux', args, options, (error, stdout) => resolve({ error, stdout }));
  });

  async function checkPane(name, row) {
    if (!name.startsWith('td-antigravity-') || !/^%\d+$/.test(row.pane)) return;
    const prior = seen.get(name);
    const samePane = prior?.pane === row.pane;
    const stamp = row.at;
    if (samePane && prior.stamp === stamp) {
      row.at = prior.at;
      return;
    }

    const capture = await run(['capture-pane', '-p', '-t', row.pane], { timeout: POLL_MS });
    const digest = capture.error ? null : createHash('sha256').update(capture.stdout).digest('hex');
    if (samePane && digest && prior.digest === digest) row.at = prior.at;
    seen.set(name, { pane: row.pane, stamp, at: row.at, digest });
  }

  async function read() {
    const listing = await run(ARGS);
    if (listing.error?.code === 'ENOENT') return null;
    const sessions = parse(listing.error ? '' : listing.stdout);
    for (const name of seen.keys()) {
      if (!sessions[name]) seen.delete(name);
    }
    await Promise.all(Object.entries(sessions).map(([name, row]) => checkPane(name, row)));
    return sessions;
  }

  // Polls and activity-now requests share the same sample and its baselines.
  let pending = null;
  return () => {
    pending ||= read().finally(() => { pending = null; });
    return pending;
  };
}

module.exports = { parse, createReader, ARGS, POLL_MS };
