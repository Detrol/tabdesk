// What tmux knows about sessions this window has not opened.
//
// A tab whose terminal was never created has no pty, and a pty is the only
// thing that reports output — so after a restart, when every restored session
// is in exactly that state, the rail's dots have nothing to go on and sit
// still while the agents work. tmux provides these details in one listing:
//
//   #{window_activity}      when the window last wrote something
//   #{pane_id}              the exact pane, for checking TUI redraws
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

const ARGS = [
  'list-panes',
  '-a',
  '-F',
  '#{session_name}\t#{window_activity}\t#{pane_id}\t#{pane_current_path}\t#{pane_title}',
];

// Slower than the eye needs, fast enough that "it went quiet" arrives while
// you still care. Each poll is one short-lived tmux process.
const POLL_MS = 2000;

/**
 * @typedef {{
 *   at: number,
 *   pane: string,
 *   title: string,
 *   cwd: string,
 *   asking?: boolean,
 * }} ActivityRow
 *
 * @typedef {{
 *   asking: boolean,
 *   askingSource: string | null,
 *   redrawSuppressed: boolean,
 *   effectiveStamp: number | null,
 *   dedupeRedraws: boolean,
 * }} ScreenClassification
 *
 * @typedef {{
 *   runtimeId?: string | null,
 *   sessionKey?: string | null,
 *   pane?: string | null,
 *   stamp?: number | null,
 *   screen?: string | null,
 *   title?: string | null,
 * }} ScreenClassificationInput
 *
 * @typedef {{
 *   classifyScreen?: (input: ScreenClassificationInput) => ScreenClassification,
 *   runtimeForSession?: (sessionName: string) => string | null,
 *   pruneScreenState?: (activeKeys: string[]) => void,
 * }} ActivityReaderOptions
 *
 * @typedef {(
 *   file: string,
 *   args: string[],
 *   options: { timeout?: number },
 *   callback: (error: (NodeJS.ErrnoException | null), stdout: string | Buffer) => void,
 * ) => unknown} ExecFileFn
 */

// Only TabDesk's own sessions: anything else on the machine's tmux server
// belongs to somebody else and is none of the rail's business.
/**
 * @param {string} stdout
 * @returns {Record<string, ActivityRow>}
 */
function parse(stdout) {
  /** @type {Record<string, ActivityRow>} */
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

/**
 * Some TUI runtimes periodically repaint an unchanged prompt. Delegate redraw
 * suppression and title-based asking checks to AgentRuntimes.classifyScreen so
 * activity polling never hardcodes runtime names or session prefixes.
 *
 * @param {ExecFileFn} execFile
 * @param {ActivityReaderOptions} [options]
 * @returns {() => Promise<Record<string, ActivityRow> | null>}
 */
function createReader(execFile, options = {}) {
  const classifyScreen =
    typeof options.classifyScreen === 'function' ? options.classifyScreen : null;
  const runtimeForSession =
    typeof options.runtimeForSession === 'function' ? options.runtimeForSession : null;
  const pruneScreenState =
    typeof options.pruneScreenState === 'function' ? options.pruneScreenState : null;

  /** @type {Map<string, { pane: string, stamp: number }>} */
  const seen = new Map();

  /**
   * @param {string[]} args
   * @param {{ timeout?: number }} [runOptions]
   * @returns {Promise<{ error: NodeJS.ErrnoException | null, stdout: string }>}
   */
  const run = (args, runOptions = {}) =>
    new Promise((resolve) => {
      execFile('tmux', args, runOptions, (error, stdout) => {
        resolve({ error, stdout: stdout == null ? '' : String(stdout) });
      });
    });

  /**
   * @param {string} name
   * @param {ActivityRow} row
   * @returns {Promise<void>}
   */
  async function checkPane(name, row) {
    if (!classifyScreen) {
      row.asking = false;
      return;
    }
    const runtimeId = runtimeForSession ? runtimeForSession(name) : null;
    const pre = classifyScreen({
      runtimeId,
      sessionKey: name,
      pane: row.pane,
      stamp: row.at,
      title: row.title,
    });
    row.asking = Boolean(pre && pre.asking);

    if (!pre || !pre.dedupeRedraws || !/^%\d+$/.test(row.pane)) {
      seen.delete(name);
      return;
    }

    const stamp = row.at;
    const prior = seen.get(name);
    if (prior && prior.pane === row.pane && prior.stamp === stamp) {
      if (typeof pre.effectiveStamp === 'number') row.at = pre.effectiveStamp;
      return;
    }

    const capture = await run(['capture-pane', '-p', '-t', row.pane], { timeout: POLL_MS });
    const next = classifyScreen({
      runtimeId,
      sessionKey: name,
      pane: row.pane,
      stamp,
      screen: capture.error ? null : capture.stdout,
      title: row.title,
    });
    if (next && typeof next.effectiveStamp === 'number') row.at = next.effectiveStamp;
    seen.set(name, { pane: row.pane, stamp });
  }

  /**
   * @returns {Promise<Record<string, ActivityRow> | null>}
   */
  async function read() {
    const listing = await run(ARGS);
    if (listing.error && listing.error.code === 'ENOENT') return null;
    const sessions = parse(listing.error ? '' : listing.stdout);
    const activeNames = Object.keys(sessions);
    for (const name of seen.keys()) {
      if (!sessions[name]) seen.delete(name);
    }
    if (pruneScreenState) pruneScreenState(activeNames);
    await Promise.all(Object.entries(sessions).map(([name, row]) => checkPane(name, row)));
    return sessions;
  }

  // Polls and activity-now requests share the same sample and its baselines.
  /** @type {Promise<Record<string, ActivityRow> | null> | null} */
  let pending = null;
  return () => {
    pending ||= read().finally(() => {
      pending = null;
    });
    return pending;
  };
}

module.exports = { parse, createReader, ARGS, POLL_MS };
