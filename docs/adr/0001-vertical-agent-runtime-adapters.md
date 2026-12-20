# Vertical Agent Runtime adapters behind main and IPC seams

TabDesk grew from a single-runtime shell by slicing features horizontally (`model.js`, `effort.js`, `autonomy.js`, `history.js`, `transcript.js`, `*-limits.js`, and runtime-specific branches in `renderer/`), forcing scattered edits across 15+ files whenever an **Agent Runtime** or capability changed. We consolidate all **Agent Runtime** behavior into a single deep `runtimes` module internally organized as one vertical definition per **Agent Runtime** (`runtimes/definitions/<id>.js`) over a shared `RuntimeKit`, exposed through two seams: a main-process interface (`AgentRuntimes`) and a serializable IPC projection (`RuntimeBridge`). A plain login shell **Session** uses `runtimeId: null` rather than pretending to be an **Agent Runtime**, all launch command and environment assembly stays in `main` (passed into `tmux` via `-e`), and `renderer/` renders strictly from declarative capabilities and **Launch Option** schemas with zero runtime ID conditionals.

## Considered Options

- **Horizontal feature modules (status quo)**: Rejected because knowledge of each **Agent Runtime** (home directories, CLI flags, session stores, quota protocols, sync exclusions, TUI quirks) leaked across `main` and `renderer/`, producing duplicated logic and silent capability drift.
- **Static JSON configuration only**: Rejected because **Agent Runtimes** differ procedurally across SQLite/JSONL stores, OAuth token refresh, OS keyring decryption, and CLI discovery commands; adapters need executable facets over shared `RuntimeKit` primitives while keeping minimal runtimes (`aider`, `cursor`) pure data.
- **Single-seam 3-method multiplexer or horizontal `stores/` + `quotas/` submodules**: Rejected because multiplexing unrelated fast local reads and network/worker reads behind one union query blurs caller contracts, while horizontal subfolders inside `runtimes/` would recreate multi-file edits per **Agent Runtime**.

## Consequences

- Adding or changing an **Agent Runtime** happens in one vertical definition file; `sync` protected paths, **Portable Bundle** v2 coverage, **Launch Option** controls, session/transcript/**Terminal File Link** parity, and renderer capabilities derive from that definition.
- Live **Usage Quota** meters never fall back to local historical token counts, and plain shell **Sessions** (`runtimeId: null`) never inherit Claude or any other **Agent Runtime**'s **Usage Quota**; local token and message history is aggregated separately across runtimes for statistics.
- Tests exercise `AgentRuntimes` and `RuntimeBridge` against real temporary `homeDir`/`userDataDir` filesystems and SQLite stores, mocking only seven external ports (`execCli`, `execUpgrade`, `fetchJson`, `readKeyring`, `watchFile`, `clock`, `getActiveSessionCounts`).
