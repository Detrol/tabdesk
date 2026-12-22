<p align="center">
  <img src="build/icon.png" width="120" alt="TabDesk icon" />
</p>

<h1 align="center">TabDesk</h1>

<p align="center">
  <strong>A heavily modified fork of <a href="https://github.com/TheJonaz/tabdesk">TabDesk</a></strong><br />
  Rebuilt by Andreas Thun to run multiple coding agents and shells side by side
  across local projects and Git worktrees.
</p>

[Getting started](#getting-started) · [Projects and sessions](#projects-and-sessions) ·
[Agent runtimes](#agent-runtimes) · [Development](#development)

## Fork notes

This fork started from Jonaz Thern's TabDesk just after **v0.1.12**. In that
version, opening a project a second time brought you back to its one terminal.
This fork separates the project from the terminal so you can run **multiple
independent sessions per project**.

For example, you can have Codex fixing a bug in one worktree, Claude Code
reviewing a change in another and a shell running tests in the main checkout.
All three live under one project in the rail. Pin the test output beside either
agent, follow a failing test's file link into the editor and switch projects
while the tests keep running.

| Area           | Upstream v0.1.12                                                  | This fork                                                                                 |
| -------------- | ----------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| Navigation     | One terminal tab per project in the rail                          | A project rail with Overview, Files and a separate strip of session tabs                  |
| Terminals      | Native X11 `xterm` windows by default                             | In-app xterm.js terminals backed by `node-pty`, with tmux for persistence                 |
| Grid           | Cycle through grid sizes to show the most recent tabs             | Pin specific sessions across projects and keep them visible as you work                   |
| Agents         | Six agent choices, with one selection per project                 | Nine runtimes, with a choice per session and launch options saved per project and runtime |
| Usage          | Claude Code plan limits and local usage                           | Live quotas for five runtimes and separate local statistics for seven                     |
| Portable setup | App preferences and Claude Code settings, instructions and memory | Version 2 bundles also carry runtime choices, launch options and files for other agents   |
| Updates        | Packages from upstream's apt repository                           | Git checkouts follow this fork's release tags                                             |

### What happens to your work when you quit

When tmux is available, TabDesk gives each agent or shell in a project its own
named tmux session, such as `td-codex-shop` for Codex in a project called `shop`.
If you quit TabDesk during a test run, the tests keep running. On startup,
TabDesk checks its saved tabs against the live tmux sessions and puts them
back under the right projects and worktrees. Select a restored tab to
**reattach to the same process** with its terminal history.

Closing a session tab or exiting the agent ends the process. You can still
**resume a saved conversation** in a new session from the project's Overview.
TabDesk reads the local conversation stores of seven agents, so the list can
include work you started outside TabDesk.

### How the agent integrations were rebuilt

In v0.1.12, `agents.js` picked the command for a project. Only Claude Code
received the selected model. This fork gives each runtime its own
[adapter](runtimes/definitions/). The adapter describes how to launch the agent,
where it saves conversations and which controls it supports. Electron's main
process builds the command and environment. The interface uses the same
definitions to show the right controls, from Codex reasoning effort to Droid
autonomy. The [runtime architecture](docs/adr/0001-vertical-agent-runtime-adapters.md)
also determines which skills and plugins you can manage and which agent files
project sync leaves alone.

The [comparison from the fork point through the runtime rebuild](https://github.com/Detrol/tabdesk/compare/84703df...6b8ff7f)
spans **215 commits and 192 changed files**. That includes the new
[project file editor](renderer/files/), [terminal file links](terminal-links.js)
and [skills and plugin manager](extensions/).

## Getting started

### Requirements

For a source install on a Linux desktop with X11, you'll need Git, Python 3, Make
and a C++ compiler. The commands below were tested with Node.js 24 and npm 12.
The [development container](.devcontainer/Dockerfile) uses Node.js 22. On that
release line, the locked development tools require 22.13 or later.

- Install `tmux` to keep project sessions running when TabDesk quits or restarts.
  Without it, TabDesk runs terminals directly and cannot reattach to them later.
- Install `sqlite3` to read SQLite session data for Codex, Antigravity CLI and opencode.
- The system theme uses `python3-gi` to read GTK colours.
- Install and sign in to the [agent runtimes](#agent-runtimes) you want to use.
  A shell works without any of them.

### Run from source

Run these commands in the root of a fresh checkout.

```bash
npm ci
./tabdesk.sh
```

The install step rebuilds `node-pty` for Electron and bundles the editor into
`renderer/files.bundle.js`. The launcher adds common agent install directories to
`PATH` and clears the inherited `TMUX` variable so you can start TabDesk from a tmux pane.

On first launch, choose the folder that contains your projects. TabDesk adopts
`~/claude-projects` automatically if it already exists. Select a project on the left,
then use **+** above the terminals to start a session. Choose **Terminal** for a shell
without an agent.

> [!WARNING]
> Start agents only in projects you trust. TabDesk launches Claude Code and Antigravity CLI
> with `--dangerously-skip-permissions` and Codex with
> `--dangerously-bypass-approvals-and-sandbox`. These agents can run commands and change
> files without asking you first.

### Startup problems

If Electron exits with a `chrome-sandbox` error, check whether your system
[restricts unprivileged user namespaces](https://documentation.ubuntu.com/release-notes/24.04/#unprivileged-user-namespace-restrictions).
On Ubuntu, the [Debian package](#install-as-a-desktop-app) includes an AppArmor
profile for the installed app and sets up Electron's sandbox during installation.
In a source checkout, make the helper setuid root. Repeat this whenever an install
or update brings a new Electron version, because the download replaces the file:

```bash
sudo chown root:root node_modules/electron/dist/chrome-sandbox
sudo chmod 4755 node_modules/electron/dist/chrome-sandbox
```

## Projects and sessions

The home row at the top of the rail opens the projects folder itself. Use it for
work that spans several projects. It has its own sessions and conversation history.
The rows below it list visible subdirectories, including symlinks to directories.
At startup, TabDesk sorts projects by the more recent of your last visit and the
directory's modification time. The **+** at the top of the rail lets you reopen
a hidden project.

- In **Overview**, select the project, a worktree or a nested repository under
  **Workspaces**. You can see its sessions, start another one or pick a conversation
  under **Earlier**. The ↺ button resumes the most recent conversation for that agent.
- Drag session tabs to reorder them within a project. TabDesk numbers extra sessions
  per runtime (`Codex ·2`) and shows conversation titles when available. Worktree
  sessions stay under their parent project.
- Use ▦ to pin up to six panels in the grid. The **× on a panel** removes it from
  the grid and leaves the session running. The **× on a session tab** ends the
  session, including its tmux session. Exiting the agent or shell ends it too.
- When a background session goes quiet or asks for input, its project moves up
  under the home row. Each session shows its own wait time. The project row
  shows the time since the most recent use or activity across its sessions.

## Agent runtimes

TabDesk offers the runtimes it finds on `PATH`. If one is missing, check that its
executable is on the desktop session's `PATH` and restart TabDesk. See
[`tabdesk.sh`](tabdesk.sh) for directories the launcher checks.

| Agent runtime   | Executable     | Launch options | Resume arguments      | Live quota |
| --------------- | -------------- | -------------- | --------------------- | ---------- |
| Claude Code     | `claude`       | Model, effort  | `--resume <id>`       | Yes        |
| Codex           | `codex`        | Model, effort  | `resume <id>`         | Yes        |
| Antigravity CLI | `agy`          | Model, effort  | `--conversation <id>` | Yes        |
| opencode        | `opencode`     | Model          | `--session <id>`      | No         |
| Kimi Code       | `kimi`         | Model, effort  | `--session <id>`      | Yes        |
| Grok            | `grok`         | Model, effort  | `--resume <id>`       | No         |
| Droid           | `droid`        | Autonomy       | `-r <id>`             | Yes        |
| Aider           | `aider`        | None           | None                  | No         |
| Cursor Agent    | `cursor-agent` | None           | None                  | No         |

Set a default in **Settings → General** or choose an agent for a specific project
in the rail. TabDesk saves launch options per project and runtime. New sessions
use those choices. Running sessions keep their settings, and resuming a saved
conversation uses the runtime's own resume command.

TabDesk starts opencode and Kimi Code with `--auto` and Grok with `--permission-mode auto`.
Droid gets `--auto <level>` on new sessions. Its default comes from
`~/.factory/settings.json` and falls back to `medium`. Kimi Code receives its effort
setting through `KIMI_MODEL_THINKING_EFFORT`.

If you used Gemini CLI, install `agy` and sign in once. Saved Gemini project choices
select Antigravity CLI. Old Gemini model overrides stay separate.

### History, instructions and usage

For agents that support resume, TabDesk reads conversations from the agent's
local session store. **Output** shows the focused session's transcript as
selectable text. If TabDesk can't read a transcript, it tries the tmux scrollback.

**Instructions** edits the project's `CLAUDE.md` for Claude Code and `AGENTS.md`
for the other runtimes. You can also edit user-wide instructions where available,
including `~/.gemini/GEMINI.md` for Antigravity and `~/.factory/AGENTS.md` for Droid.
**Skills & plugins** lets you browse packages by agent and scope, edit skills
and preview installs. Available actions depend on the runtime.

The status bar shows CPU, RAM, a clock and live plan usage. The usage meters
follow the focused session's agent or the project's agent in Overview and Files.
Shell sessions hide the meters. When available, the bar also shows Codex credits
and prepaid balances for Claude Code, Droid and Kimi Code.

**Settings → Statistics** counts messages and tokens from local session stores
across projects. TabDesk caches file scans in `usage-stats-cache.json` in its
user data directory.

## Files and preview

- Open **Files** to browse the project or switch to one of its worktrees. The
  editor flags files that change on disk while you're editing them.
- Click a file reference such as `src/app.js:42` in a terminal to jump to that
  line in Files. Text files outside the project open in a read-only window inside
  TabDesk. Hover over the link to copy its path. Drag a file into a terminal
  to insert its quoted path at the prompt.
- **Run** can start the project's own app or open its website in your browser.
  **Preview** displays static HTML and can start Node.js, Python, Laravel, Rust
  and Go projects. Laravel uses `php artisan serve`. Hover over an element in
  the preview to inspect its HTML.
- **Screenshot** saves the focused terminal panel as a PNG in `~/Pictures`.
  Press `F11` to toggle fullscreen.

## Configuration

Change the projects folder in **Settings → General**. This reloads the window.
Sessions running in tmux survive the reload. To use another folder for one launch,
set `TABDESK_PROJECTS_DIR` without changing the saved preference.

```bash
TABDESK_PROJECTS_DIR="$HOME/projects" ./tabdesk.sh
```

[`.env.example`](.env.example) lists optional environment variables. TabDesk doesn't
load `.env` automatically. If you use one, include only the variables you want to
override and source it before launching.

```bash
set -a
. ./.env
set +a
./tabdesk.sh
```

### Theme and language

TabDesk stores preferences in `settings.json` in Electron's user data directory
(`~/.config/tabdesk/` by default when running from source). Both theme and
language default to `system`.

```json
{ "theme": "system", "language": "system" }
```

The system theme follows GTK and falls back to a light or dark palette if the
GTK probe fails. Presets include Dracula, Nord, Solarized, Gruvbox, One,
Catppuccin, Tokyo Night, Monokai and Neon. To add your own, place a JSON file
in [`themes/`](themes/).
See [`neon.json`](themes/neon.json) for the palette and optional token and terminal
overrides.

The interface is available in English and Swedish. System language checks
`LANGUAGE`, `LC_ALL`, `LC_MESSAGES` and `LANG` in that order, with English as the
fallback. Pick `en` or `sv` to override it.

### Moving between machines

Under **Settings → Sync**, choose **Export / import** to move preferences, runtime
choices, launch options, instructions and agent memory in a `.tabdesk` bundle.
Project source files and session transcripts stay on the original machine.

You can also configure an SFTP server and choose which projects to send or receive.
TabDesk asks for approval before running code received over sync.

## Development

The VS Code Dev Container includes Electron's Linux libraries and tmux. Choose
**Reopen in Container** to install dependencies. It forwards the Linux host's X11
display and expects `DISPLAY` and `~/.Xauthority` on the host.

```bash
npm run lint
npm run typecheck
npm run build:editor
./tabdesk.sh
```

Run `npm run build:editor` after changing the editor sources. The default terminal
uses xterm.js and `node-pty`. The optional native X11 backend in [`term-embed.js`](term-embed.js)
requires `xterm` and `xdotool` and is disabled by default (`EMBED_NATIVE = false` in
[`renderer/renderer.js`](renderer/renderer.js)).

### Desktop launchers and updates

The [application menu](extras/tabdesk.desktop) and [autostart](extras/tabdesk-autostart.desktop)
entries both assume the checkout lives at `/srv/dev/tabdesk`. Adjust `Exec` and
`Icon` for your checkout before copying them to `~/.local/share/applications/`
and `~/.config/autostart/`, respectively. The [guard](extras/tabdesk-guard.sh)
restarts TabDesk after a crash. Launching it again focuses the existing window.
To load new code, choose **Restart TabDesk** in the tray icon's menu. Sessions
keep running in tmux.

In a Git checkout, the built-in updater follows `v*` release tags from `origin`.
It requires a clean checkout, fast-forwards to the release tag and runs `npm install`
if the dependency files changed. Packaged builds have no Git updater.

### Install as a desktop app

To build the Debian package and tarball, supply the
[package maintainer](https://www.electron.build/v26/docs/linux/) on the command line.
Replace the example name and email with your own. The install command assumes amd64.

```bash
npm run dist -- --config.deb.maintainer="Your Name <you@example.org>" --publish never
version=$(node -p "require('./package.json').version")
sudo apt install "./dist/tabdesk_${version}_amd64.deb"
```

The Debian package installs TabDesk in `/opt/TabDesk` and adds it to the
Development menu. It pulls in `xterm` and `xdotool` even though the default
terminal doesn't use them. Install `tmux` and `sqlite3` separately for session
persistence and SQLite-backed history.

## Project layout

| Path                                                                         | Role                                                                               |
| ---------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| [`main.js`](main.js), [`preload.js`](preload.js)                             | Electron windows, terminal lifecycle and renderer IPC                              |
| [`renderer/`](renderer/)                                                     | Project rail, session tabs, grid, editor and settings                              |
| [`runtimes/definitions/`](runtimes/definitions/)                             | One adapter per agent runtime, including launch options, session stores and quotas |
| [`extensions/`](extensions/)                                                 | Skills and plugin management                                                       |
| [`project-files/`](project-files/), [`terminal-links.js`](terminal-links.js) | Project and worktree access, file editing and terminal links                       |
| [`app-runner.js`](app-runner.js), [`preview-runner.js`](preview-runner.js)   | App launch and live preview                                                        |
| [`sync/`](sync/), [`runtimes/portable.js`](runtimes/portable.js)             | Project sync and portable bundles                                                  |
| [`settings.js`](settings.js), [`theme.js`](theme.js), [`i18n/`](i18n/)       | Preferences, theme engine and translations                                         |

See the [glossary](GLOSSARY.md) and [runtime architecture decision](docs/adr/0001-vertical-agent-runtime-adapters.md)
for the terms and design behind the runtime adapters.

## License

[MIT](LICENSE) © Andreas Thun · based on [TabDesk](https://github.com/TheJonaz/tabdesk) © Jonaz Thern
