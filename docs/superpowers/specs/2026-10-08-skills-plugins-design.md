# Skills and plugins in TabDesk

## User outcome

Manage agent skills and plugins from one overview. Include shared user packages, runtime-specific user packages and project packages. Read skills, create/edit owned skills, install complete packages, remove packages, and enable/disable them per agent where the runtime has a real supported control. User approved this direction with `kör` on 2026-10-08.

## Interface

A Skills & plugins rail button opens an overlay following Instructions. Tabs select Skills or Plugins; selectors choose project context, agent (including All) and scope (including All), and search matches names/descriptions. Rows show name, description, source/scope, runtime availability and plugin ownership. The selected item opens a detail pane with its path, version/source where known, skill text or plugin components, and supported actions. Empty/loading/error states are visible. Keyboard navigation, labels and focus return work. Late responses cannot replace a newer selection. Dirty skill text is guarded before selection/filter/tab/close changes.

Global items remain browsable even with no projects open. Project context is independent of scope: global skill availability can depend on project overrides. Shared physical skill directories are deduplicated by real path, while preserving all runtime discovery paths. Same-name distinct packages remain distinct. A plugin-owned skill links to its parent plugin and is not edited as an owned skill.

## Runtime behavior

Read actual runtime files and native inventory rather than treating a TabDesk boolean or the shared lock file as proof. Codex uses `skills/list`, `skills/config/write` and effective config via its app-server; native plugin CLI handles plugin inventory/install/remove. Claude uses documented skillOverrides and native plugin commands. OpenCode uses skill permissions. Droid uses disabledSkills. Other runtimes are inventoried using confirmed roots; actions with no verified native mechanism are disabled with a reason. Manual-only invocation is not disabled. Plugin disable affects its complete skill/tool/hook package. Existing CLI sessions may need a new session to observe configuration changes; do not terminate sessions.

Known direct roots include `.agents/skills` plus each runtime's specific roots. Honor runtime home environment overrides where documented. Built-in/system/plugin skill packages are read-only. Imported packages are read-only; the user can create an owned copy. Changes to shared owned content explain that other readers use the same files.

## Installation and removal

Skills accept a local package directory or an HTTPS Git source. Preserve the whole package (SKILL.md, scripts, references, assets). Preview discoverable package names before install; never execute package code. Install selected packages to shared or agent-owned/project roots. Reject malformed names, traversal, special files, escaping symlinks, oversized packages and existing destinations. Agent-only removal detaches only that runtime's registration/link where this genuinely removes its access; direct shared discovery requires its native disable control. Removing a whole shared skill requires an explicit confirmation naming consumers and moves the exact package to recoverable task-managed trash. Never recursively delete a symlink target. Plugin installs/removes use native runtime commands and supported scope; preview/confirmation communicates package components and scope. No installation or mutation of the owner's actual agents is done as a test.

## Boundaries

Main resolves and validates paths. Renderer actions use opaque inventory IDs, selected agent/scope/project and structured install inputs, never arbitrary destination paths. Project selection is restricted to the currently admitted TabDesk projects. Revalidate inventory and file identity before mutation. Preserve unrelated config keys and protect edits with file revisions. Atomic writes fail cleanly. Shell commands use separate argv, bounded output, and deadlines; no shell interpolation. Configuration errors are surfaced rather than overwritten with defaults.

## Implementation

Use small CommonJS modules in `extensions/` for common filesystem/command/config helpers, skills, plugins and the facade. Add narrow IPC/preload methods and a renderer module using existing theme/i18n patterns. Include runtime modules in the explicit package build list. Reuse native platform dialogs and installed APIs; JSONC/TOML parsing/editing libraries are justified only for preserving real runtime configuration.

## Verification and delivery

Unit checks use temporary homes/projects and mocked CLIs. Cover source identity, shared symlinks, configuration preservation, disabled vs missing, unsupported actions, conflict writes, package safety, duplicate names and failure handling. UI checks use a separate Electron instance with its own user-data directory, fixture home/projects, isolated TMUX_TMPDIR and debugging port. No user window or user tmux sessions are driven. Run appropriate Node tests, lint, build and packaging inclusion checks. Local work is delivered in an isolated feature worktree. Push/integration and application Restart are separate from the implementation request.

## Implemented runtime limits

| Runtime     | Skill toggle                  | Plugin manager                                                                                              |
| ----------- | ----------------------------- | ----------------------------------------------------------------------------------------------------------- |
| Codex       | Native app-server             | Native inventory/install/remove; user enablement with effective project/policy checks                       |
| Claude      | Native skillOverrides         | Native global/project installation; global/project/local controls                                           |
| OpenCode    | Native wildcard permissions   | Config/local-file inventory and native install; remove registrations; no verified toggle                    |
| Droid       | Native disabledSkills         | Native install/remove; base/local settings and policy-aware enablement                                      |
| Grok        | No verified per-skill control | Native user installation and single-plugin repository removal; project rows read-only, active state unknown |
| Antigravity | No verified per-skill control | Native global manager                                                                                       |
| Kimi        | No verified per-skill control | Interactive native manager only; exposed as a limitation                                                    |

The project selector defines the effective availability context. Selecting global settings removes that project context. Shared content edits affect every consumer; access changes follow each runtime's supported configuration semantics. Existing sessions may need a new agent session. Successful file saves retain one bounded previous version; conflict errors identify any additional recovery file. Imported/plugin/system packages remain read-only.
