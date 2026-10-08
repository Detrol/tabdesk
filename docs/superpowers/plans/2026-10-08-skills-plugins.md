# Skills and plugins implementation plan

> **For agentic workers:** Execute independent owned tasks with subagent-driven-development and review the complete change before delivery.

**Goal:** Provide the approved skills/plugins manager across shared, agent and project scopes.

**Architecture:** A main-process service resolves inventory IDs and delegates to skills and native plugin operations. A separate renderer overlay consumes a stable API. Runtime state remains authoritative.

**Tech Stack:** Electron, CommonJS, Node filesystem/child_process, existing renderer CSS/i18n, JSONC/TOML parsing where native tools do not expose configuration.

**Spec:** `docs/superpowers/specs/2026-10-08-skills-plugins-design.md`

## Global constraints

- No user-owned TabDesk window or tmux sessions may be driven during testing.
- No test may mutate real user skills, plugin installations or configuration.
- Use native enable/disable semantics; unsupported operations must explain their limitation.
- Preserve unrelated configuration and skill files; no arbitrary renderer destination paths.
- Do not push, integrate, restart or deploy as part of local implementation.

## Review focus

- Two runtimes share one symlink target: changing one runtime's access must not change another's content.
- The user switches project/item during a slow request: the older response must be discarded.
- A config file is malformed or changed externally: fail without discarding its current content.
- An import contains an escaping link or an existing destination: reject before committing any package files.
- A plugin action fails, or a runtime has no supported toggle: surface its failure without reporting enabled/disabled success.

## Contract shared by tasks

`extensions/index.js` exports `createExtensions(options)`; options can inject fixture `home`, `getAgents`, `validProject`, `run` and `rpc`. Context passed to worker modules is `{ home, projectPath, agents, run, rpc }`. `run(bin, argv, { cwd, timeout } = {})` resolves `{ stdout, stderr }` and rejects on failure. `rpc(method, params, { cwd } = {})` uses an isolated Codex app-server without starting a model turn.

`extensions/skills.js` and `extensions/plugins.js` export `list(ctx)` and operation functions accepting `(ctx, args)`. Inventory rows: `{ id, kind, name, description, scope: 'global'|'project', source: 'shared'|agentId|'plugin'|'system', path, version?, pluginId?, agents: [{ id, label, enabled: boolean|null, toggle: boolean, reason?: string }], editable, removable }`. Action results use `{ ok, error?, code?, needsNewSession?, content?, revision?, items?, warnings? }`. Skills additionally implement `read`, `write`, `create`, `preview`, `install`, `remove`, `setEnabled`; plugins implement `read`, `preview`, `install`, `remove`, `setEnabled`.

Facade API: `list({ projectPath })` returns `{ ok, skills, plugins, agents, warnings }`; `read/write/create/preview/install/remove/setEnabled(args)` select `kind: 'skill'|'plugin'`. IPC methods named `extensions:list/read/write/create/preview/install/remove/set-enabled/choose-source`; preload exposes `extensionsList/Read/Write/Create/Preview/Install/Remove/SetEnabled/ChooseSource`.

## Tasks

### Task 1: Service boundary and reusable helpers (root)

- [x] Create `extensions/common.js` with atomic revision-aware config/filesystem writes, stable IDs, bounded process runner and isolated Codex JSON-RPC calls.
- [x] Create `extensions/index.js` to validate admitted projects, installed agents, operation types and local dialog source tokens. Serialize mutations so native config reads/writes do not race each other.
- [x] Wire narrow handlers in `main.js` and `preload.js`. Add extension modules and omitted `instructions.js` to the explicit build list; add necessary dependencies and tests to package scripts.
- [x] Check fixture-backed service validation and bounded command behavior with `node --test test/extensions-service.test.js`.

### Task 2: Skills catalogue and package management (skills worker)

- [x] Implement confirmed roots, metadata reading, physical deduplication and per-agent availability in `extensions/skills.js` using the shared contract.
- [x] Implement native toggles, owned skill editing/creation and complete package preview/install/removal with source and revision validation.
- [x] Add focused fixture/mocked native tests in `test/extensions-skills.test.js` for shared identity, duplicate names, disabled/missing distinction, collisions and unsafe imports; run the file and confirm no real user paths are mutated.

### Task 3: Native plugins (plugins worker)

- [x] Implement `extensions/plugins.js` inventory from confirmed native registries/CLIs. Honor actual runtime support and project scope.
- [x] Implement details, supported native toggle/install/remove with argv and bounded failures. Link plugin skills/components when manifest metadata is available.
- [x] Add mocked fixture tests in `test/extensions-plugins.test.js`, including invalid IDs/scopes, failures and read-only/required plugin states.

### Task 4: Overview and detail UI (UI worker)

- [x] Add `renderer/extensions.js` plus rail button/overlay markup, theme-aware CSS, English/Swedish copy. Use the facade contract, active project's context and available project list supplied by a small renderer hook.
- [x] Implement tab/filter/search, status badges and native checkboxes, detail editing, create/install preview, scoped removal confirmations, loading/errors and focus/dirty/race handling.
- [x] Add renderer checks in `test/extensions-renderer.test.js` for late replies, dirty edits and unsupported/failed toggle behavior.

### Task 5: Integration and independent verification (root/reviewer)

- [x] Reconcile the task APIs, then run `node --test --test-concurrency=1 test/*.test.js`, `npm run lint`, `npm run typecheck`, `npm run build:editor`, and the existing mock Electron regression checks.
- [x] Add/run `test/ui-extensions.mjs` in a fixture instance with separate home/profile/projects/tmux/debugger. Capture its overview/details and verify skill editing/toggling plus plugin actions using fixture CLIs.
- [x] Obtain independent correctness/security/scope review, fix concrete findings and rerun affected checks.
- [x] Update the task ledger with evidence and deliver the local worktree/commit plus any runtime support limitations. Do not claim the guarded app has changed.

## Verification evidence

- All Node checks: 305 passed, including 58 extension checks. Run sequentially to avoid the existing reload lifecycle test's short deadline becoming flaky under concurrent Electron processes.
- `npm run lint`, `npm run typecheck`, editor build and packaging inclusion checks passed.
- Existing mocked Electron checks passed through editor, renderer/session, tab wrapping, reload lifecycle, project-root transitions, settings and pending starts. The latest renderer/session check also passed after adding the extension leave guard.
- The separate extensions UI instance verified owned create/read/edit, per-agent skill disable into fixture native settings, complete local package preview/install/remove, dirty cancellation, plugin disable and native-selector install/remove. Native plugin CLIs were mocked.
- Independent service/security/UI/native contract reviews found and fixed stale selection during async inventory, shared-root aliases, incomplete scans, wildcard/inline/config precedence, symlink/descriptor save races, unsupported-state filters and dirty removal. Final security spotcheck reported no unresolved findings.
- Full `npm test` reaches the existing `test/main.js` keyring test and cannot complete because `safeStorage.isEncryptionAvailable()` is false in this session. Isolated keyring attempts did not resolve it; the owner keyring was not changed. This is an environment gap, not a full-suite pass.
- Work remains local on `feat/skills-plugins` in `.worktrees/skills-plugins`. No push, integration, guard reload or Restart was performed.

Grok contract check: the [native inspector](https://github.com/xai-org/grok-build/blob/main/crates/codegen/xai-grok-shell/src/inspect/mod.rs) reports trust in its enabled field. The adapter keeps active state unknown, inventories scoped paths and only permits source-confirmed user installation and unambiguous single-plugin repository removal. Droid scoped/pinned selectors are preserved verbatim.
